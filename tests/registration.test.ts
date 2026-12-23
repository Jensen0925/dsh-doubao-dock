import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, existsSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { test, vi } from 'vitest'
import { apply, Config, inject, name } from '../src/index.js'
import { ROUTES } from '../src/http.js'
import { DockService, ROUTE_PREFIX } from '../src/service.js'
import { DockStore } from '../src/store.js'
import { ConversationCapacityError, FileConversationStore } from '../src/conversations.js'
import { DoubaoClient, DoubaoError } from '../src/doubao/client.js'
import { getAccountScheduler, resetAccountScheduler } from '../src/doubao/request-scheduler.js'
import { BridgeStartupError, liveBridge } from '../src/doubao/bridge.js'
import type { GenerateOptions, HostChunk } from '../src/adapter.js'
import type { ModelConfig } from '../src/types.js'

type Context = Parameters<typeof apply>[0]
type WebContext = Parameters<Parameters<Context['inject']>[1]>[0]
type RegisteredRoute = Parameters<WebContext['webServer']['register']>[0]
type HostPeer = NonNullable<Parameters<RegisteredRoute['handler']>[2]>
type Admission = ReturnType<WebContext['connection']['admit']>
type Rejection = Extract<Admission, { rejection: unknown }>['rejection']

async function collect(stream: AsyncIterable<HostChunk>): Promise<HostChunk[]> {
  const chunks: HostChunk[] = []
  for await (const chunk of stream) chunks.push(chunk)
  return chunks
}

function fixture(entryId?: string, connectionAvailable = true) {
  const home = mkdtempSync(join(tmpdir(), 'doubao-registration-'))
  const previous = process.env.DOUBAO_DOCK_HOME
  const adapters: Array<{ providers: string[]; adapter: unknown }> = []
  const directories: unknown[][] = []
  const discoveries: Array<{ namespace: string; discover: () => Promise<unknown[]> }> = []
  const routes: RegisteredRoute[] = []
  const requestedServices: string[][] = []
  const cleanups: Array<() => unknown> = []
  const events: Array<[string, string]> = []
  const accessChecks: IncomingMessage[] = []
  let rejection: Rejection | undefined
  let admittedPeer: HostPeer = { principal: { kind: 'owner' }, signal: new AbortController().signal }
  const connection = {
    admit(req: IncomingMessage): Admission {
      assert.equal(this, connection, 'the host connection method must retain its receiver')
      accessChecks.push(req)
      return rejection === undefined ? { peer: admittedPeer } : { rejection }
    },
  }
  let registrationsReleased = 0
  const disposable = () => () => { registrationsReleased++ }
  const effect = (callback: () => unknown) => {
    const result = callback()
    if (typeof result === 'function') cleanups.push(result as () => unknown)
    return result
  }
  const ctx: Context = {
    ...(entryId === undefined ? {} : { fiber: { entry: { options: { id: entryId } } } }),
    effect,
    llm: {
      registerAdapter(providers, adapter) { adapters.push({ providers, adapter }); return disposable() },
      registerConfigurableProviders(entries) { directories.push(entries); return disposable() },
      registerModelDiscovery(namespace, discover) { discoveries.push({ namespace, discover }); return disposable() },
    },
    get() { return undefined },
    emit(event, provider) { events.push([event, provider]) },
    inject(services, callback) {
      requestedServices.push(services)
      if (!connectionAvailable && services.includes('connection')) return
      callback({
        effect,
        connection,
        webServer: {
          register(route) { routes.push(route); return disposable() },
        },
      })
    },
  }
  return {
    home, ctx, adapters, directories, discoveries, routes, requestedServices, events, accessChecks,
    rejectRequests(status: Rejection | undefined) { rejection = status },
    admitAs(peer: HostPeer) { admittedPeer = peer },
    activate(config: Parameters<typeof apply>[1] = {}) {
      process.env.DOUBAO_DOCK_HOME = home
      try { return apply(ctx, config) }
      finally {
        if (previous === undefined) delete process.env.DOUBAO_DOCK_HOME
        else process.env.DOUBAO_DOCK_HOME = previous
      }
    },
    rawRequest(path: string, body: unknown = {}, method = 'POST', peer?: HostPeer) {
      const route = routes.find(route => route.path === ROUTE_PREFIX + path)
      assert.ok(route, `route ${path} must be registered`)
      let bodyRead = false
      const req = Object.assign(Readable.from((function* () {
        bodyRead = true
        yield Buffer.from(JSON.stringify(body))
      })()), {
        method, url: ROUTE_PREFIX + path,
        headers: { 'content-type': 'application/json', host: 'localhost' },
      }) as IncomingMessage
      return new Promise<{ status: number; body: string; bodyRead: boolean; req: IncomingMessage; headers: Record<string, string> }>((resolve, reject) => {
        const headers: Record<string, string> = {}
        const res = {
          statusCode: 200,
          setHeader(name: string, value: string) { headers[name.toLowerCase()] = value },
          end(body = '') { resolve({ status: res.statusCode, body, bodyRead, req, headers }) },
        }
        try { Promise.resolve(route.handler(req, res as unknown as ServerResponse, peer)).catch(reject) }
        catch (error) { reject(error) }
      })
    },
    async request(path: string, body: unknown): Promise<Record<string, unknown>> {
      const response = await this.rawRequest(path, body)
      const result = JSON.parse(response.body) as Record<string, unknown>
      assert.equal(response.status, 200, String(result.error ?? 'HTTP request failed'))
      return result
    },
    released: () => registrationsReleased,
    dispose() {
      for (const cleanup of cleanups.reverse()) cleanup()
      rmSync(home, { recursive: true, force: true })
    },
  }
}

test('package identity and Config expose an enabled-by-default native plugin', () => {
  assert.equal(name, 'dsh-doubao-dock')
  assert.deepEqual(inject, ['llm'])
  assert.equal(typeof apply, 'function')
  assert.equal(Config({}).enabled, true)
  assert.equal(Config({ enabled: false }).enabled, false)
  assert.equal(Config({}).autoRestartRunning, false)
  assert.equal(Config({ autoRestartRunning: true }).autoRestartRunning, true)
  assert.equal(Config({ autoRestartRunning: false }).autoRestartRunning, false)
  assert.equal(Config({}).bridgeConfirmTimeoutSeconds, 120)
  assert.equal(Config({ bridgeConfirmTimeoutSeconds: 45 }).bridgeConfirmTimeoutSeconds, 45)
  assert.equal(Config({}).theme, 'auto')
  assert.equal(Config({ theme: 'dark' }).theme, 'dark')
  assert.deepEqual(Config({}).allowedPluginTools, [])
  assert.deepEqual(Config({ allowedPluginTools: ['example_plugin_lookup'] }).allowedPluginTools, ['example_plugin_lookup'])
})

test('activation returns a valid void Cordis effect and installs the adapter, directory and discovery', () => {
  const f = fixture()
  try {
    // Real Cordis rejects a plain service instance as "Invalid effect" and rolls routes back.
    assert.equal(f.activate(), undefined)
    assert.equal(f.adapters.length, 1)
    assert.deepEqual(f.adapters[0]?.providers, ['doubao'])
    assert.equal(typeof (f.adapters[0]?.adapter as { prepareCall?: unknown }).prepareCall, 'function')
    assert.equal(f.directories.length, 1)
    assert.equal(f.directories[0]?.length, 1)
    const directory = f.directories[0]?.[0] as Record<string, unknown>
    assert.equal(directory.provider, 'doubao')
    assert.equal(directory.displayName, '豆包工作 · Doubao Work')
    assert.equal(directory.settingsNs, name)
    assert.deepEqual(directory.settingsPath, [])
    assert.equal(directory.declared, false)
    assert.equal(f.discoveries.length, 1)
    assert.equal(f.discoveries[0]?.namespace, name)
    assert.deepEqual(f.requestedServices, [['webServer', 'connection']])
  } finally { f.dispose() }
})

function removalFixture() {
  const f = fixture(), store = new DockStore(f.home)
  const add = (name: string) => store.account(store.saveSession({
    cookie: `sessionid=offline-${name}`, userAgent: 'Offline', capturedAt: '2026-12-07', query: { aid: 'offline', device_id: 'offline' },
  }, { userId: name }, name, 'manual').id)!
  const kept = add('kept'), removed = add('removed')
  const conversations = new FileConversationStore(f.home)
  conversations.set('shared', removed, { conversationId: 'removed-thread' })
  conversations.set('shared', kept, { conversationId: 'kept-thread' })
  return { ...f, store, removed, kept, conversations, scheduler: getAccountScheduler(removed.id),
    dispose() { f.dispose(); resetAccountScheduler(removed.id); resetAccountScheduler(kept.id) },
  }
}

test('removing an idle account reclaims only its local cursor slots and retains its durable pause', async () => {
  const f = removalFixture()
  try {
    const rows = Array.from({ length: 4096 }, (_, index) => {
      const account = index === 0 ? f.removed : f.kept
      return { sessionId: index < 2 ? 'shared' : 'other-' + index, accountId: account.id, userId: account.identity?.userId,
        conversation: { conversationId: 'thread-' + index } }
    })
    writeFileSync(f.conversations.file, JSON.stringify({ version: 1, bindings: rows }))
    assert.throws(() => new FileConversationStore(f.home).reserve('new', f.kept), ConversationCapacityError)
    f.activate()
    f.scheduler.pause(new DoubaoError('offline', 'RISK_CHALLENGE', 429))
    await f.request('/accounts/remove', { id: f.removed.id })
    const saved = new FileConversationStore(f.home)
    assert.equal(saved.get('shared', f.removed), undefined)
    assert.equal(saved.get('shared', f.kept)?.conversationId, 'thread-1')
    saved.reserve('new', f.kept)()
    f.scheduler.pause(new DoubaoError('late', 'GENERATION_UNCONFIRMED', 409))
    assert.equal(new DockStore(f.home).requestBarrier(f.removed)?.code, 'RISK_CHALLENGE')
  } finally { f.dispose() }
})

test('an account removed during generation keeps its observer and local cursors through the last ACK', async () => {
  const f = removalFixture()
  vi.stubEnv('DOUBAO_DOCK_DESKTOP_IDENTITY', '0')
  const model: ModelConfig = { id: 'offline', modelItemKey: '9', name: 'Offline', mode: 'work', source: 'manual', enabled: true,
    contextWindow: 128000, maxTokens: 8192, images: false, reasoning: false, tools: false, thinking: 'disabled' }
  const stream = vi.spyOn(DoubaoClient.prototype, 'streamWorkChat').mockImplementation(async function* () {
    yield { text: 'first answer' }
    yield { conversation: { conversationId: 'late-ack' }, text: 'last answer' }
    yield { done: true }
  })
  let iterator: AsyncIterator<HostChunk> | undefined
  try {
    f.store.mutate(state => { state.models = [model] })
    f.activate()
    const adapter = f.adapters[0].adapter as { stream(options: GenerateOptions): AsyncIterable<HostChunk> }
    iterator = adapter.stream({ sessionId: 'new', model: model.id, messages: [{ role: 'user', content: 'offline' }] })[Symbol.asyncIterator]()
    assert.equal((await iterator.next()).value?.type, 'block-start')
    await f.request('/accounts/remove', { id: f.removed.id })
    f.scheduler.pause(new DoubaoError('offline', 'GENERATION_UNCONFIRMED', 409))
    assert.equal(new DockStore(f.home).requestBarrier(f.removed)?.code, 'GENERATION_UNCONFIRMED')
    assert.equal(new FileConversationStore(f.home).get('shared', f.removed)?.conversationId, 'removed-thread')
    assert.equal((await iterator.next()).value?.type, 'text-delta')
    assert.equal((await iterator.next()).value?.type, 'text-delta')
    assert.equal(new FileConversationStore(f.home).get('new', f.removed)?.conversationId, 'late-ack')
    while (!(await iterator.next()).done) { /* Let the adapter save its late cursor and release its lease. */ }
    const saved = new FileConversationStore(f.home)
    assert.equal(saved.get('shared', f.removed), undefined)
    assert.equal(saved.get('new', f.removed), undefined)
    assert.equal(saved.get('shared', f.kept)?.conversationId, 'kept-thread')
    assert.equal(saved.getActiveAccountId('new'), f.removed.id, 'a late ACK must retain the removed local account as this session’s history owner')
    f.scheduler.pause(new DoubaoError('late', 'RISK_CHALLENGE', 429))
    assert.equal(new DockStore(f.home).requestBarrier(f.removed)?.code, 'GENERATION_UNCONFIRMED')
  } finally { await iterator?.return?.(); stream.mockRestore(); vi.unstubAllEnvs(); f.dispose() }
})

test('removing a session history owner still requires transfer approval before sending it to the retained account', async () => {
  const f = removalFixture()
  vi.stubEnv('DOUBAO_DOCK_DESKTOP_IDENTITY', '0')
  const model: ModelConfig = { id: 'offline-transfer', modelItemKey: '9', name: 'Offline', mode: 'work', source: 'manual', enabled: true,
    contextWindow: 128000, maxTokens: 8192, images: false, reasoning: false, tools: false, thinking: 'disabled' }
  const requests: Array<{ prompt: string; conversation?: { conversationId: string } }> = []
  const stream = vi.spyOn(DoubaoClient.prototype, 'streamWorkChat').mockImplementation(async function* (prompt, options) {
    requests.push({ prompt, ...(options.conversation ? { conversation: structuredClone(options.conversation) } : {}) })
    yield { conversation: { conversationId: 'fresh-retained-account-thread', requestMode: 'chat' } }
    yield { text: 'offline answer' }
    yield { done: true }
  })
  try {
    // The retained account has an older cursor. The removed account is made the
    // newest owner, then its removal must preserve that owner without its cursor.
    f.conversations.set('shared', f.kept, { conversationId: 'older-kept-thread', requestMode: 'chat' })
    f.conversations.set('shared', f.removed, { conversationId: 'removed-owner-thread', requestMode: 'chat' })
    f.store.mutate(state => { state.models = [model] })
    f.activate()
    await f.request('/accounts/remove', { id: f.removed.id })

    const afterRemoval = new FileConversationStore(f.home)
    assert.equal(afterRemoval.getActiveAccountId('shared'), f.removed.id)
    assert.equal(afterRemoval.get('shared', f.removed), undefined)
    assert.equal(afterRemoval.get('shared', f.kept)?.conversationId, 'older-kept-thread')

    const state = JSON.parse((await f.rawRequest('/state', {}, 'GET')).body) as Record<string, unknown>
    assert.equal(state.activeAccountId, f.kept.id)
    assert.equal((state.accounts as Array<{ id: string }>).some(account => account.id === f.removed.id), false)

    const adapter = f.adapters[0]?.adapter as { stream(options: GenerateOptions): AsyncIterable<HostChunk> }
    const messages: NonNullable<GenerateOptions['messages']> = [
      { role: 'user', content: 'private history from the removed account' },
      { role: 'assistant', content: [{ type: 'text', text: 'earlier answer' }] },
      { role: 'user', content: 'continue under the retained account' },
    ]
    const blocked = await collect(adapter.stream({ sessionId: 'shared', model: model.id, messages }))
    const failure = blocked.at(-1)
    assert.ok(failure?.type === 'finish' && failure.reason.failure?.code === 'HISTORY_TRANSFER_REQUIRED')
    assert.equal(requests.length, 0, 'the retained account receives no request before approval')

    const pending = (JSON.parse((await f.rawRequest('/state', {}, 'GET')).body) as { historyTransfers: Array<{ id: string; fromAccountId: string; toAccountId: string }> }).historyTransfers
    assert.equal(pending.length, 1)
    assert.equal(pending[0]?.fromAccountId, f.removed.id, 'the confirmation identifies the original local owner even though it is absent from settings')
    assert.equal(pending[0]?.toAccountId, f.kept.id)
    await f.request('/conversations/transfer', { id: pending[0]!.id, allow: true })

    const retried = await collect(adapter.stream({ sessionId: 'shared', model: model.id, messages }))
    assert.equal(retried.at(-1)?.type, 'finish')
    assert.equal(requests.length, 1)
    assert.equal(requests[0]?.conversation, undefined, 'approval starts a new target-account thread instead of resuming its older cursor')
    assert.match(requests[0]!.prompt, /private history from the removed account/)
    assert.match(requests[0]!.prompt, /continue under the retained account/)
    assert.equal(new FileConversationStore(f.home).getActiveAccountId('shared'), f.kept.id)
  } finally { stream.mockRestore(); vi.unstubAllEnvs(); f.dispose() }
})

test('a failed removal keeps local cursors and a failed cleanup cannot undo a committed removal', async () => {
  const f = removalFixture()
  const cleanup = vi.spyOn(FileConversationStore.prototype, 'forgetAccount').mockImplementation(() => { throw new Error('private-storage-detail') })
  const mutate = vi.spyOn(DockStore.prototype, 'mutate')
  try {
    f.activate()
    mutate.mockImplementationOnce(() => { throw new Error('offline persistence failure') })
    const failed = await f.rawRequest('/accounts/remove', { id: f.removed.id })
    assert.ok(failed.status >= 400)
    assert.equal(cleanup.mock.calls.length, 0)
    assert.doesNotThrow(() => f.scheduler.assertAvailable())
    assert.ok(new DockStore(f.home).account(f.removed.id))
    assert.equal((await f.request('/accounts/remove', { id: f.removed.id })).ok, true)
    assert.deepEqual(cleanup.mock.calls, [[f.removed.id]])
    const saved = new DockStore(f.home)
    assert.equal(saved.account(f.removed.id), undefined)
    assert.equal(saved.account()?.id, f.kept.id)
    const activities = saved.snapshot('activities').activities
    assert.ok(activities.some(row => row.action === 'account.remove' && row.status === 'success'))
    assert.ok(activities.some(row => row.errorCode === 'CONVERSATION_CLEANUP_FAILED' && row.accountId === f.removed.id))
    assert.doesNotMatch(JSON.stringify(activities), /private-storage-detail/)
    f.scheduler.pause(new DoubaoError('late', 'RISK_CHALLENGE', 429))
    assert.equal(new DockStore(f.home).requestBarrier(f.removed), undefined)
  } finally { mutate.mockRestore(); cleanup.mockRestore(); f.dispose() }
})

test('plugin configuration controls automatic restart in the registered adapter, with explicit false overriding the environment', async () => {
  for (const [config, envRestart, expected] of [
    [{}, undefined, false],
    [{ autoRestartRunning: true }, undefined, true],
    [{}, '1', true],
    [{ autoRestartRunning: false }, '1', false],
    [{ bridgeConfirmTimeoutSeconds: 45 }, undefined, false],
  ] as const) {
    const f = fixture()
    const ensure = vi.spyOn(liveBridge, 'ensure').mockRejectedValue(new BridgeStartupError('请手动退出豆包后重试。'))
    const previous = process.env.DOUBAO_DOCK_BRIDGE_RESTART
    if (envRestart === undefined) delete process.env.DOUBAO_DOCK_BRIDGE_RESTART
    else process.env.DOUBAO_DOCK_BRIDGE_RESTART = envRestart
    try {
      const store = new DockStore(f.home)
      store.saveSession({ cookie: 'sessionid=offline-bridge-config', userAgent: 'Offline Browser', capturedAt: '2026-12-06', query: { aid: 'offline', device_id: 'offline' } }, { userId: 'offline-config-user' }, 'Offline', 'manual')
      store.mutate(state => { state.models = [{ id: 'offline-bridge-model', modelItemKey: '9', name: 'Offline', mode: 'work', source: 'manual', enabled: true, contextWindow: 128000, maxTokens: 8192, images: false, reasoning: false, tools: false, thinking: 'disabled' }] })
      f.activate(config)
      const adapter = f.adapters[0].adapter as { stream(options: GenerateOptions): AsyncIterable<HostChunk> }
      const chunks: HostChunk[] = []
      const model = store.snapshot().models.find(model => model.enabled)!
      assert.ok(model)
      for await (const chunk of adapter.stream({ model: model.id, messages: [{ role: 'user', content: 'offline' }] })) chunks.push(chunk)
      assert.equal(ensure.mock.calls.length, 1)
      assert.equal(ensure.mock.calls[0][1]?.autoRestartRunning, expected)
      assert.equal(ensure.mock.calls[0][1]?.interactive, true)
      assert.equal(ensure.mock.calls[0][1]?.confirmTimeoutMs, ((config as { bridgeConfirmTimeoutSeconds?: number }).bridgeConfirmTimeoutSeconds ?? 120) * 1000)
      const last = chunks.at(-1)
      assert.ok(last?.type === 'finish')
      assert.equal(last.reason.failure?.code, 'BRIDGE_RESTART_REQUIRED')
    } finally {
      ensure.mockRestore()
      if (previous === undefined) delete process.env.DOUBAO_DOCK_BRIDGE_RESTART
      else process.env.DOUBAO_DOCK_BRIDGE_RESTART = previous
      f.dispose()
    }
  }
})

test('settings namespaces follow the loader entry id and safely fall back when empty', () => {
  for (const entryId of ['custom-doubao-row', '', undefined]) {
    const f = fixture(entryId)
    try {
      f.activate()
      const expected = entryId || name
      assert.equal((f.directories[0]?.[0] as { settingsNs: string }).settingsNs, expected)
      assert.equal(f.discoveries[0]?.namespace, expected)
    } finally { f.dispose() }
  }
})

test('disabling the signing bridge blocks both settings requests and the registered chat adapter', async () => {
  const f = fixture(), previous = process.env.DOUBAO_DOCK_SIGNED_BRIDGE
  const direct = vi.fn(async () => { throw new Error('unsigned account request must never be sent') })
  const ensure = vi.spyOn(liveBridge, 'ensure').mockImplementation(async () => { assert.fail('a disabled signer must not launch the client') })
  vi.stubGlobal('fetch', direct)
  process.env.DOUBAO_DOCK_SIGNED_BRIDGE = '0'
  try {
    const store = new DockStore(f.home)
    store.saveSession({ cookie: 'sessionid=offline-disabled-signing', userAgent: 'Offline', capturedAt: '2026-12-07', query: { aid: 'offline', device_id: 'offline' } }, { userId: 'offline-disabled-user' }, 'Offline', 'manual')
    const model: ModelConfig = { id: 'offline-disabled-model', modelItemKey: '9', name: 'Offline', mode: 'work', source: 'manual', enabled: true, contextWindow: 128000, maxTokens: 8192, images: false, reasoning: false, tools: false, thinking: 'disabled' }
    store.mutate(state => { state.models = [model] })
    f.activate()
    for (const [path, body] of [['/quota/refresh', {}], ['/models/test', { id: model.id }]] as const) {
      const response = await f.rawRequest(path, body)
      assert.equal(response.status, 409)
      assert.equal(JSON.parse(response.body).code, 'BRIDGE_DISABLED')
    }
    const adapter = f.adapters[0].adapter as { stream(options: GenerateOptions): AsyncIterable<HostChunk> }
    const chunks: HostChunk[] = []
    for await (const chunk of adapter.stream({ model: model.id, messages: [{ role: 'user', content: 'offline' }] })) chunks.push(chunk)
    const last = chunks.at(-1)
    assert.ok(last?.type === 'finish')
    assert.equal(last.reason.failure?.code, 'BRIDGE_DISABLED')
    assert.equal(direct.mock.calls.length, 0)
    assert.equal(ensure.mock.calls.length, 0)
  } finally {
    if (previous === undefined) delete process.env.DOUBAO_DOCK_SIGNED_BRIDGE
    else process.env.DOUBAO_DOCK_SIGNED_BRIDGE = previous
    vi.unstubAllGlobals()
    ensure.mockRestore()
    f.dispose()
  }
})

test('enabled false installs no effects, routes or services and does not write config', () => {
  const f = fixture()
  try {
    assert.equal(f.activate({ enabled: false }), undefined)
    assert.equal(f.adapters.length + f.directories.length + f.discoveries.length + f.routes.length, 0)
    assert.equal(f.requestedServices.length, 0)
    assert.equal(existsSync(join(f.home, 'state.json')), false)
  } finally { f.dispose() }
})

test('generation timeouts persist via the owner settings route without changing model drafts', async () => {
  const f = fixture()
  try {
    const store = new DockStore(f.home)
    store.saveSession({ cookie: 'sessionid=private-timeout-test', userAgent: 'Private Browser', capturedAt: '2026-12-14' }, { userId: 'offline' }, '测试', 'manual')
    f.activate()
    const state = async () => JSON.parse((await f.rawRequest('/state', {}, 'GET')).body)
    const before = await state()
    assert.deepEqual(before.workTimeouts, { firstResponseSeconds: 180, idleSeconds: 180, totalMinutes: 30 })
    assert.equal((await f.rawRequest('/work-timeouts', {}, 'GET')).status, 405)
    const limits = { firstResponseSeconds: 3600, idleSeconds: 1, totalMinutes: 60 }
    const saved = await f.request('/work-timeouts', limits)
    assert.deepEqual(saved, { ...before, workTimeouts: limits })
    assert.doesNotMatch(JSON.stringify(saved), /private-timeout-test|Private Browser/)
    assert.deepEqual(new DockStore(f.home).snapshot().workTimeouts, limits)
    for (const invalid of [
      {}, { ...limits, firstResponseSeconds: 3601 }, { ...limits, idleSeconds: 0 },
      { ...limits, totalMinutes: 59 }, { ...limits, totalMinutes: 241 },
      { ...limits, firstResponseSeconds: 1, idleSeconds: 61, totalMinutes: 1 },
      { ...limits, idleSeconds: '2' }, { ...limits, totalMinutes: 60.1 }, { ...limits, extra: 'private-input' },
    ]) {
      const response = await f.rawRequest('/work-timeouts', invalid)
      assert.equal(response.status, 400)
      assert.equal(JSON.parse(response.body).code, 'INVALID_INPUT')
      assert.doesNotMatch(response.body, /private-input|private-timeout-test/)
    }
    assert.deepEqual((await state()).workTimeouts, limits)
    assert.deepEqual(new DockStore(f.home).snapshot().workTimeouts, limits)
  } finally { f.dispose() }
})

test('timeout drafts merge atomically across windows and reject overlapping or incompatible changes', async () => {
  const f = fixture()
  try {
    f.activate()
    const readState = async () => JSON.parse((await f.rawRequest('/state', {}, 'GET')).body)
    const { workTimeouts: expected, modelRevision } = await readState()
    const save = (changes: Record<string, number>) => f.request('/work-timeouts', { expected, changes })
    await save({ firstResponseSeconds: 270 })
    const merged = await save({ idleSeconds: 210 })
    const limits = { firstResponseSeconds: 270, idleSeconds: 210, totalMinutes: 30 }
    assert.deepEqual(merged.workTimeouts, limits)
    assert.equal(merged.modelRevision, modelRevision)
    assert.deepEqual((await save({ idleSeconds: 210 })).workTimeouts, limits)

    for (const changes of [{ firstResponseSeconds: 300, totalMinutes: 45 }, { totalMinutes: 3 }]) {
      const response = await f.rawRequest('/work-timeouts', { expected, changes })
      assert.equal(response.status, 409)
      assert.equal(JSON.parse(response.body).code, 'WORK_TIMEOUT_CONFLICT')
    }
    for (const invalid of [
      { expected, changes: {} }, { expected, changes: [] }, { expected, changes: { extra: 1 } },
      { expected, changes: { idleSeconds: '5' } }, { expected, changes: { totalMinutes: 2 } },
      { expected, changes: { totalMinutes: 60 }, extra: 1 }, { expected: {}, changes: { idleSeconds: 5 } },
    ]) {
      assert.equal((await f.rawRequest('/work-timeouts', invalid)).status, 400)
    }
    assert.deepEqual((await readState()).workTimeouts, limits)
    assert.deepEqual(new DockStore(f.home).snapshot().workTimeouts, limits)
  } finally { f.dispose() }
})

test('every HTTP path is exact, unique and scoped to the plugin prefix', () => {
  const f = fixture()
  try {
    f.activate()
    assert.deepEqual(f.routes.map(route => route.path).sort(), ROUTES.map(path => ROUTE_PREFIX + path).sort())
    assert.equal(new Set(f.routes.map(route => route.path)).size, ROUTES.length)
    for (const route of f.routes) {
      assert.equal(route.kind, 'exact')
      assert.equal(route.auth, 'required')
      assert.equal(typeof route.handler, 'function')
    }
    f.dispose()
    assert.equal(f.released(), ROUTES.length + 3)
  } finally { rmSync(f.home, { recursive: true, force: true }) }
})

test.for([401, 403, 503] as const)('host access rejection %i blocks every route before reading the body or dispatching', async status => {
  const f = fixture()
  const dispatch = vi.spyOn(DockService.prototype, 'dispatch')
  try {
    f.activate()
    f.rejectRequests(status)
    for (const path of ROUTES) {
      for (const method of ['GET', 'POST']) {
        const response = await f.rawRequest(path, {}, method)
        assert.equal(response.status, status, `${method} ${path}`)
        assert.equal(response.body, '')
        assert.equal(response.bodyRead, false)
        assert.equal(f.accessChecks.at(-1), response.req)
      }
    }
    assert.equal(f.accessChecks.length, ROUTES.length * 2)
    assert.equal(dispatch.mock.calls.length, 0)
  } finally {
    dispatch.mockRestore()
    f.dispose()
  }
})

test('host access is checked per request and admitted requests still reach the HTTP handler', async () => {
  const f = fixture()
  try {
    f.activate()
    const allowed = await f.rawRequest('/state', {}, 'GET')
    assert.equal(allowed.status, 200)
    assert.equal(JSON.parse(allowed.body).ok, true)
    f.rejectRequests(401)
    assert.equal((await f.rawRequest('/state', {}, 'GET')).status, 401)
    f.rejectRequests(undefined)
    const resumed = await f.rawRequest('/state', {}, 'GET')
    assert.equal(resumed.status, 200)
    assert.equal(JSON.parse(resumed.body).ok, true)
    assert.equal(f.accessChecks.length, 3)
  } finally { f.dispose() }
})

test.for(['0.2.2-rc.5', '0.2.3-alpha.2', '0.3.0-rc.1', '0.3.0-rc.2', '0.3.0-rc.3'] as const)('settings reads and writes return JSON over HTTP with DSH %s admission', async version => {
  const f = fixture()
  // Since 0.2.3-alpha.2 the web server passes the Peer it has already admitted.
  const peer: HostPeer | undefined = version === '0.2.2-rc.5' ? undefined : { principal: { kind: 'owner' }, signal: new AbortController().signal }
  const errors: unknown[] = []
  const server = createServer((req, res) => {
    const route = f.routes.find(route => route.path === req.url)
    if (!route) { res.writeHead(404); res.end(); return }
    Promise.resolve().then(() => route.handler(req, res, peer)).catch(error => {
      errors.push(error)
      res.writeHead(400)
      res.end()
    })
  })
  try {
    f.activate()
    // Re-admitting a modern request must not replace the host-selected identity.
    if (peer) f.rejectRequests(503)
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    assert.ok(address && typeof address !== 'string')
    const base = `http://127.0.0.1:${address.port}${ROUTE_PREFIX}`
    const state = await fetch(base + '/state')
    assert.equal(state.status, 200)
    assert.match(state.headers.get('content-type') ?? '', /^application\/json/)
    assert.equal((await state.json()).ok, true)
    const saved = await fetch(base + '/models/save', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ expectedRevision: 0, models: [] }) })
    assert.equal(saved.status, 200)
    assert.match(saved.headers.get('content-type') ?? '', /^application\/json/)
    assert.equal((await saved.json()).ok, true)
    assert.equal(f.accessChecks.length, peer ? 0 : 2)
    assert.deepEqual(errors, [])
  } finally {
    server.closeAllConnections()
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
    f.dispose()
  }
})

test.for([
  { label: 'non-owner', kind: 'remote', ended: false, status: 403 },
  { label: 'ended owner', kind: 'owner', ended: true, status: 401 },
] as const)('$label Peers cannot read or modify any management route', async ({ kind, ended, status }) => {
  const controller = new AbortController()
  if (ended) controller.abort()
  const peer: HostPeer = { principal: { kind }, signal: controller.signal }
  const dispatch = vi.spyOn(DockService.prototype, 'dispatch')
  try {
    for (const source of ['connection admission', 'host-selected Peer']) {
      const f = fixture()
      try {
        f.activate()
        if (source === 'connection admission') f.admitAs(peer)
        // In the modern case the fallback would admit an owner, but must never run.
        for (const path of ROUTES) {
          for (const method of ['GET', 'POST']) {
            const response = await f.rawRequest(path, {}, method, source === 'host-selected Peer' ? peer : undefined)
            assert.equal(response.status, status, `${source}: ${method} ${path}`)
            assert.equal(response.body, '')
            assert.equal(response.bodyRead, false)
          }
        }
        assert.equal(f.accessChecks.length, source === 'connection admission' ? ROUTES.length * 2 : 0)
      } finally { f.dispose() }
    }
    assert.equal(dispatch.mock.calls.length, 0)
  } finally { dispatch.mockRestore() }
})

test('HTTP routes are not registered when the host connection service is unavailable', () => {
  const f = fixture(undefined, false)
  try {
    f.activate()
    assert.deepEqual(f.requestedServices, [['webServer', 'connection']])
    assert.equal(f.routes.length, 0)
  } finally { f.dispose() }
})

test('registered discovery reads the current catalog without gateway access', async () => {
  const f = fixture()
  try {
    assert.equal(f.activate(), undefined)
    const discover = f.discoveries[0]?.discover
    assert.ok(discover)
    assert.deepEqual(await discover(), [])
    const model: ModelConfig = {
      id: 'work-test-fixture', name: 'Test model', modelItemKey:'5',mode:'work',source:'manual', enabled: true,
      contextWindow: 81920, maxTokens: 4096, images: false,
      reasoning: false, tools: true, thinking: 'auto', badge: '限时优惠 0.01x',
    }
    await f.request('/models/save', { expectedRevision: 0, models: [model] })
    assert.deepEqual(await discover(), [{
      id: model.id, name: model.name, contextWindow: model.contextWindow,
      maxTokens: model.maxTokens, inputModalities: ['text'],
    }])
    const adapter = f.adapters[0]?.adapter as { listModels(provider: string): Promise<Record<string, unknown>[]> }
    const [listed] = await adapter.listModels('doubao')
    assert.equal(listed.id, model.id)
    assert.equal(listed.name, model.name)
    assert.equal(listed.description, model.badge)
    assert.deepEqual(listed.badge, { text: model.badge, tone: 'info' })
    await f.request('/models/save', { expectedRevision: 1, models: [] })
    assert.deepEqual(await discover(), [])
  } finally { f.dispose() }
})

test('model discovery labels subscription requirements without changing model ids or saved names', async () => {
  const f = fixture()
  try {
    f.activate()
    const model: ModelConfig = {
      id: '5', name: '豆包 2.1 Pro', modelItemKey: '5', mode: 'work', source: 'remote', enabled: true,
      contextWindow: 128000, maxTokens: 8192, images: false, reasoning: false, tools: true, thinking: 'auto', badge: '0.65x',
    }
    await f.request('/models/save', { expectedRevision: 0, models: [model] })
    const entries = await f.discoveries[0].discover() as Array<{ id: string; name: string }>
    assert.equal(entries[0].id, '5')
    assert.equal(entries[0].name, '豆包 2.1 Pro（订阅专享）')
    const saved = new DockStore(f.home).snapshot().models
    assert.equal(saved[0].name, '豆包 2.1 Pro')
    assert.equal(saved[0].badge, '0.65x')
  } finally { f.dispose() }
})
