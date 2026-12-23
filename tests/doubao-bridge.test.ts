import { test, vi } from 'vitest'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DoubaoClient, DoubaoError, WorkRiskDiagnosticError, type WorkStreamEvent } from '../src/doubao/client.js'
import { candidateUserDataDirs, findDesktopIdentity, readLocalStateIdentity } from '../src/doubao/desktop-identity.js'
import { BridgeStartupError, bridgeRestartAllowed, ensureBridge, forgetBridgeAttempts, jsonPageProgram, pickTarget, streamPageProgram, type BridgeEnsureOptions, type BridgeTransport } from '../src/doubao/bridge.js'
import { publicError } from '../src/service.js'
import { PATHS } from '../src/doubao/protocol.js'
import { resetAccountScheduler, resumeAccountScheduler } from '../src/doubao/request-scheduler.js'
import type { DoubaoSessionSecret, ModelConfig } from '../src/types.js'

const session: DoubaoSessionSecret = { cookie: 'sessionid=private-session', userAgent: 'Own Browser/1', referer: 'https://www.doubao.com/chat/', secChUa: '"Chromium";v="147"', query: { aid: 'own-aid', device_id: 'own-device', fp: 'own-fp' }, capturedAt: '2026-12-06' }
const model: ModelConfig = { id: 'seed-lite-7b', modelItemKey: 'seed-lite-7b', name: 'Lite', mode: 'work', source: 'fallback', enabled: true, contextWindow: 128000, maxTokens: 8192, images: false, reasoning: true, tools: true, thinking: 'enabled' }
const frame = (event: string, data: unknown): string => `id: 1\nevent: ${event}\ndata: ${JSON.stringify(data)}\n\n`
const textBlock = (text: string, id = 'answer', parent = '', type = 10000): unknown => ({ block_type: type, block_id: id, parent_id: parent, content: { text_block: { text } } })
const end = frame('SSE_REPLY_END', { end_type: 3 })
const collect = async (stream: AsyncIterable<WorkStreamEvent>): Promise<WorkStreamEvent[]> => { const out: WorkStreamEvent[] = []; for await (const event of stream) out.push(event); return out }
const identityText = (userId: string): string => JSON.stringify({ data: { name: '测试账号', user_id_str: userId, error_code: 0 } })

test('desktop identity reads only aha.device.device_id and derives the client fingerprint', () => {
  const home = mkdtempSync(join(tmpdir(), 'doubao-identity-'))
  try {
    const config = join(home, 'config')
    mkdirSync(join(config, 'doubao'), { recursive: true })
    writeFileSync(join(config, 'doubao', 'Local State'), JSON.stringify({ aha: { device: { device_id: '1234567890123456' } } }))
    assert.deepEqual(readLocalStateIdentity(join(config, 'doubao')), { deviceId: '1234567890123456', source: join(config, 'doubao', 'Local State') })
    assert.deepEqual(findDesktopIdentity({ XDG_CONFIG_HOME: config }, 'linux', home), { deviceId: '1234567890123456', fp: 'verify_1234567890123456', webId: '1234567890123456', source: join(config, 'doubao', 'Local State') })
    assert.equal(readLocalStateIdentity(home), undefined)
    assert.ok(candidateUserDataDirs({}, 'darwin', home).includes(join(home, 'Library', 'Application Support', 'Doubao')))
  } finally { rmSync(home, { recursive: true, force: true }) }
})

test('bridge target selection and page programs keep the request explicit', () => {
  const list = [
    { type: 'page', url: 'devtools://devtools/bundled/toolbox.html', webSocketDebuggerUrl: 'ws://devtools' },
    { type: 'page', url: 'doubao://doubao-chat', webSocketDebuggerUrl: 'ws://chat' },
  ]
  assert.equal(pickTarget(list)?.webSocketDebuggerUrl, 'ws://chat')
  assert.equal(pickTarget([{ type: 'page', url: 'https://example.com/' }]), undefined)
  const stream = streamPageProgram('https://www.doubao.com/chat/completion?aid=1', '{"a":1}')
  assert.match(stream, /fetch\("https:\/\/www\.doubao\.com\/chat\/completion\?aid=1"/)
  assert.match(stream, /agw-js-conv/)
  assert.match(stream, /AbortController/)
  assert.match(jsonPageProgram('https://www.doubao.com/x', '{}'), /method: 'POST'/)
  assert.match(jsonPageProgram('https://www.doubao.com/x'), /method: 'GET'/)
})

test.each([
  'https://www.doubao.com.attacker.invalid/chat/',
  'https://www.doubao.com@attacker.invalid/chat/',
  'https://www.doubao.com:8443/chat/',
  'http://www.doubao.com/chat/',
  'doubao://doubao-chat.attacker.invalid/',
  'doubao://doubao-chat@attacker.invalid/',
  'doubao://doubao-chat:9222/',
  'chrome://doubao-chat.attacker.invalid/',
  'chrome://doubao-chat@attacker.invalid/',
  'chrome://doubao-chat:9222/',
  'not a URL',
])('bridge target selection rejects a lookalike or nonofficial page: %s', url => {
  const fake = { type: 'page', url, webSocketDebuggerUrl: 'ws://untrusted-page' }
  const official = { type: 'page', url: 'https://www.doubao.com/chat/', webSocketDebuggerUrl: 'ws://official-page' }
  assert.equal(pickTarget([fake]), undefined)
  assert.equal(pickTarget([fake, official]), official)
})

test.each(['doubao://doubao-chat', 'doubao://doubao-chat/chat?source=dock#work', 'chrome://doubao-chat', 'chrome://doubao-chat/chat?source=dock#work', 'https://www.doubao.com/chat/', 'https://www.doubao.com:443/chat/'])('bridge target selection accepts an official page: %s', url => {
  const target = { type: 'page', url, webSocketDebuggerUrl: 'ws://official-page' }
  assert.equal(pickTarget([target]), target)
})

test('a failed bridge launch is attempted once per port until its retry window passes', async () => {
  forgetBridgeAttempts()
  let launches = 0
  const options = { available: async () => false, launch: async () => { launches++; return false } }
  assert.equal(await ensureBridge(9333, options), false)
  assert.equal(await ensureBridge(9333, options), false)
  assert.equal(launches, 1)
})

test.each(['http-risk', 'json-risk', 'sse-risk'] as const)('a signed %s refusal stops locally without a direct probe or generation replay', async refusal => {
  let direct = 0, streamed = 0, identities = 0
  const bridgeTransport: BridgeTransport = {
    available: async () => true,
    ensure: async () => true,
    json: async () => { identities++; return { status: 200, text: identityText('u1') } },
    stream: async function* (_url, _body, _port, _signal, onResponse, expectedUserId) {
      streamed++
      assert.equal(expectedUserId, 'u1')
      onResponse?.({ status: refusal === 'http-risk' ? 429 : 200, contentType: refusal === 'sse-risk' ? 'text/event-stream' : 'application/json' })
      if (refusal === 'sse-risk') yield frame('STREAM_ERROR', { error_code: 710022004, decision: { type: 'verify' } })
      else yield JSON.stringify({ code: 710022004, decision: { type: 'verify' } })
    },
  }
  const client = new DoubaoClient({ session, identity: { userId: 'u1' }, bridgeTransport,
    fetch: async () => { direct++; throw new Error('unsigned request forbidden') },
  })
  await assert.rejects(collect(client.streamWorkChat('hi', { model, requestMode: 'chat' })), error => error instanceof WorkRiskDiagnosticError && error.code === 'RISK_CHALLENGE')
  await assert.rejects(client.getQuota(), error => error instanceof DoubaoError && error.code === 'RISK_CHALLENGE' && error.local)
  assert.equal(streamed, 1)
  assert.equal(identities, 1, 'the paused client must not probe the account again')
  assert.equal(direct, 0)
})

test('the default transport signs the first and following generations without a direct probe', async () => {
  let direct = 0, streamed = 0
  const bridgeTransport: BridgeTransport = {
    available: async () => true,
    ensure: async () => true,
    json: async () => ({ status: 200, text: identityText('u1') }),
    stream: async function* (_url, _body, _port, _signal, _onResponse, expectedUserId) {
      streamed++
      assert.equal(expectedUserId, 'u1')
      yield frame('STREAM_CHUNK', textBlock('好'))
      yield end
    },
  }
  const client = new DoubaoClient({ session, identity: { userId: 'u1' }, bridgeTransport,
    fetch: async () => { direct++; throw new Error('unsigned request forbidden') },
  })
  for (const prompt of ['hi', 'again']) {
    const events = await collect(client.streamWorkChat(prompt, { model, requestMode: 'chat' }))
    assert.equal(events.map(event => event.text ?? '').join(''), '好')
  }
  assert.equal(direct, 0)
  assert.equal(streamed, 2)
})

test('a different desktop account blocks generation even when the obsolete fallback policy is requested', async () => {
  let direct = 0, streamed = 0
  const bridgeTransport: BridgeTransport = {
    available: async () => true,
    ensure: async () => true,
    json: async () => ({ status: 200, text: identityText('someone-else') }),
    stream: async function* () { streamed++; yield frame('STREAM_CHUNK', textBlock('must not be sent')); yield end },
  }
  const client = new DoubaoClient({ session, identity: { userId: 'u1' }, bridgePolicy: 'fallback', bridgeTransport,
    fetch: async () => { direct++; throw new Error('unsigned request forbidden') },
  })
  await assert.rejects(collect(client.streamWorkChat('hi', { model, requestMode: 'chat' })), error => error instanceof DoubaoError && error.code === 'BRIDGE_ACCOUNT_MISMATCH' && error.local)
  assert.equal(direct, 0)
  assert.equal(streamed, 0)
})

test('a dispatched signed generation connection failure stops after one attempt without a direct replay', async () => {
  let direct = 0, streamed = 0
  const bridgeTransport: BridgeTransport = {
    available: async () => true,
    ensure: async () => true,
    json: async () => ({ status: 200, text: identityText('u1') }),
    stream: async function* () { streamed++; throw new Error('private bridge socket closed after acceptance') },
  }
  const client = new DoubaoClient({ session, identity: { userId: 'u1' }, bridgeTransport,
    fetch: async () => { direct++; throw new Error('unsigned request forbidden') },
  })
  await assert.rejects(collect(client.streamWorkChat('hi', { model, requestMode: 'chat' })), error => {
    assert.ok(error instanceof DoubaoError)
    assert.equal(error.code, 'BRIDGE_TRANSPORT')
    assert.doesNotMatch(error.message, /private|socket/)
    return true
  })
  assert.equal(streamed, 1)
  assert.equal(direct, 0)
})

test('signed task ACK polling uses each original generation key without creating a replacement generation', async () => {
  let direct = 0
  const bridgeKeys: string[] = [], polledIds: string[] = []
  const bridgeTransport: BridgeTransport = {
    available: async () => true,
    ensure: async () => true,
    json: async (url, body, _port, _signal, _protocol, expectedUserId) => {
      assert.equal(expectedUserId, 'u1')
      if (new URL(url).pathname === PATHS.identity) return { status: 200, text: identityText('u1') }
      assert.equal(new URL(url).pathname, PATHS.ack)
      polledIds.push(...JSON.parse(body!).msg_ids)
      return { status: 200, text: JSON.stringify({ code: 0, data: { msgs: [{ body: { agent_finished: true } }] } }) }
    },
    stream: async function* (_url, body, _port, _signal, _onResponse, expectedUserId) {
      assert.equal(expectedUserId, 'u1')
      bridgeKeys.push(String(JSON.parse(body).option.unique_key))
      yield frame('STREAM_CHUNK', textBlock('好')) + end
    },
  }
  const client = new DoubaoClient({ session, identity: { userId: 'u1' }, bridgeTransport,
    fetch: async () => { direct++; throw new Error('unsigned task or ACK request forbidden') },
  })
  for (const prompt of ['first task', 'next task']) {
    const events = await collect(client.streamWorkChat(prompt, { model, requestMode: 'task' }))
    assert.equal(events.at(-1)?.done, true)
  }
  assert.equal(bridgeKeys.length, 2)
  assert.notEqual(bridgeKeys[0], bridgeKeys[1])
  assert.deepEqual(polledIds, bridgeKeys.map(key => `${key}:own-device:own-aid:message:0`))
  assert.equal(direct, 0)
})

test('restarting the official client is opt-in', () => {
  assert.equal(bridgeRestartAllowed({}), false)
  assert.equal(bridgeRestartAllowed({ DOUBAO_DOCK_BRIDGE_RESTART: '0' }), false)
  assert.equal(bridgeRestartAllowed({ DOUBAO_DOCK_BRIDGE_RESTART: '1' }), true)
})

test('every generation prepares and verifies the signer before dispatch and passes its explicit restart preference', async () => {
  for (const autoRestartRunning of [undefined, false, true]) {
    const order: string[] = []
    let direct = 0
    const bridgeTransport: BridgeTransport = {
      available: async () => true,
      ensure: async (port, options) => {
        order.push('preflight')
        assert.equal(port, 9339)
        assert.equal(options?.autoRestartRunning, autoRestartRunning)
        assert.equal(options?.interactive, true)
        assert.ok(options?.signal instanceof AbortSignal)
        return true
      },
      json: async (_url, _body, _port, _signal, _protocol, expectedUserId) => {
        order.push('identity')
        assert.equal(expectedUserId, 'u1')
        return { status: 200, text: identityText('u1') }
      },
      stream: async function* () { order.push('signed-request'); yield frame('STREAM_CHUNK', textBlock('好')) + end },
    }
    const client = new DoubaoClient({ session, identity: { userId: 'u1' }, bridgePort: 9339, bridgeTransport, autoRestartRunning,
      fetch: async () => { direct++; throw new Error('unsigned request forbidden') },
    })
    await collect(client.streamWorkChat('first', { model, requestMode: 'chat' }))
    await collect(client.streamWorkChat('next', { model, requestMode: 'chat' }))
    assert.deepEqual(order, ['preflight', 'identity', 'signed-request', 'preflight', 'identity', 'signed-request'])
    assert.equal(direct, 0)
  }
})

test('manual exit and failed graceful quit stop before all dispatch and allow a later signed user retry', async () => {
  for (const code of ['BRIDGE_RESTART_REQUIRED', 'BRIDGE_QUIT_FAILED'] as const) {
    let preparations = 0, requests = 0, identities = 0, direct = 0
    const message = '请保存内容并手动退出豆包，再重新发起会话。'
    const bridgeTransport: BridgeTransport = {
      available: async () => true,
      ensure: async () => { if (++preparations === 1) throw new BridgeStartupError(message, code); return true },
      json: async () => { identities++; return { status: 200, text: identityText('u1') } },
      stream: async function* () { requests++; yield frame('STREAM_CHUNK', textBlock('好')) + end },
    }
    const client = new DoubaoClient({ session, identity: { userId: 'u1' }, bridgeTransport,
      fetch: async () => { direct++; throw new Error('unsigned request forbidden') },
    })
    await assert.rejects(collect(client.streamWorkChat('first', { model, requestMode: 'chat' })), (error: unknown) => {
      assert.ok(error instanceof DoubaoError)
      assert.equal(error.local, true)
      assert.deepEqual(publicError(error), { status: 409, code, error: message })
      return error.code === code
    })
    assert.equal(requests, 0)
    assert.equal(identities, 0)
    await collect(client.streamWorkChat('retry after exit', { model, requestMode: 'chat' }))
    assert.equal(preparations, 2)
    assert.equal(requests, 1)
    assert.equal(identities, 1)
    assert.equal(direct, 0)
  }
})

test('a stalled preflight uses its own deadline and aborts without any signed or direct dispatch', async () => {
  vi.useFakeTimers()
  let direct = 0, signed = 0
  let preflightSignal: AbortSignal | undefined
  const bridgeTransport: BridgeTransport = {
    available: async () => true,
    ensure: async (_port, options) => { preflightSignal = options?.signal; return new Promise<boolean>(() => {}) },
    json: async () => { signed++; throw new Error('must not verify an account') },
    stream: async function* () { signed++; throw new Error('must not generate') },
  }
  try {
    const client = new DoubaoClient({ session, identity: { userId: 'u1' }, bridgeTransport, timeoutMs: 100, bridgePrepareTimeoutMs: 500,
      fetch: async () => { direct++; throw new Error('unsigned request forbidden') },
    })
    const failed = assert.rejects(collect(client.streamWorkChat('blocked', { model, requestMode: 'chat' })), error => {
      assert.ok(error instanceof DoubaoError)
      assert.equal(error.code, 'BRIDGE_RESTART_REQUIRED')
      assert.equal(error.status, 409)
      assert.equal(error.local, true)
      assert.match(error.message, /签名桥准备超时/)
      assert.match(error.message, /本轮未发送聊天请求/)
      return true
    })
    await vi.advanceTimersByTimeAsync(499)
    assert.equal(preflightSignal?.aborted, false, 'the generation deadline must not interrupt preflight')
    await vi.advanceTimersByTimeAsync(1)
    await failed
    assert.equal(preflightSignal?.aborted, true)
    assert.equal(direct, 0)
    assert.equal(signed, 0)
    assert.equal(vi.getTimerCount(), 0)
  } finally { vi.useRealTimers() }
})

test('a successful preflight can outlast the generation budget without reducing the signed generation budget', async () => {
  vi.useFakeTimers()
  let direct = 0, streamed = 0
  const started = Date.now()
  const bridgeTransport: BridgeTransport = {
    available: async () => true,
    ensure: async () => { await new Promise<void>(resolve => setTimeout(resolve, 150)); return true },
    json: async () => ({ status: 200, text: identityText('u1') }),
    stream: async function* () {
      streamed++
      assert.equal(Date.now() - started, 150)
      await new Promise<void>(resolve => setTimeout(resolve, 80))
      yield frame('STREAM_CHUNK', textBlock('好')) + end
    },
  }
  try {
    const client = new DoubaoClient({ session, identity: { userId: 'u1' }, bridgeTransport, timeoutMs: 100, bridgePrepareTimeoutMs: 500,
      fetch: async () => { direct++; throw new Error('unsigned request forbidden') },
    })
    const completed = collect(client.streamWorkChat('after startup', { model, requestMode: 'chat' }))
    await vi.advanceTimersByTimeAsync(150)
    assert.equal(streamed, 1)
    await vi.advanceTimersByTimeAsync(80)
    const events = await completed
    assert.equal(events.map(event => event.text ?? '').join(''), '好')
    assert.equal(events.at(-1)?.done, true)
    assert.equal(direct, 0)
    assert.equal(vi.getTimerCount(), 0)
  } finally { vi.useRealTimers() }
})

test('cancelling a pending startup rejects immediately and prevents dispatch even if preflight finishes late', async () => {
  const controller = new AbortController()
  let direct = 0, signed = 0
  let finish!: () => void
  let seenOptions: BridgeEnsureOptions | undefined
  const bridgeTransport: BridgeTransport = {
    available: async () => true,
    ensure: async (_port, options) => { seenOptions = options; await new Promise<void>(resolve => { finish = resolve }); return true },
    json: async () => { signed++; throw new Error('cancelled request cannot verify a page') },
    stream: async function* () { signed++; throw new Error('cancelled request cannot generate') },
  }
  const client = new DoubaoClient({ session, identity: { userId: 'u1' }, bridgeTransport,
    fetch: async () => { direct++; throw new Error('unsigned request forbidden') },
  })
  const pending = collect(client.streamWorkChat('cancelled', { model, requestMode: 'chat', signal: controller.signal }))
  assert.ok(finish)
  controller.abort()
  assert.equal(seenOptions?.signal?.aborted, true)
  await assert.rejects(pending, { name: 'AbortError' })
  finish()
  await Promise.resolve()
  assert.equal(direct, 0)
  assert.equal(signed, 0)
})

test('renewing an account immediately aborts stalled preflight without any signed or direct dispatch', async () => {
  const accountId = randomUUID()
  let direct = 0, signed = 0
  let preflightSignal: AbortSignal | undefined
  const bridgeTransport: BridgeTransport = {
    available: async () => true,
    ensure: async (_port, options) => { preflightSignal = options?.signal; return new Promise<boolean>(() => {}) },
    json: async () => { signed++; throw new Error('old account cannot be verified') },
    stream: async function* () { signed++; throw new Error('old account cannot generate') },
  }
  try {
    const client = new DoubaoClient({ session, identity: { userId: 'u1' }, accountId, bridgeTransport,
      fetch: async () => { direct++; throw new Error('unsigned request forbidden') },
    })
    const failed = assert.rejects(collect(client.streamWorkChat('old login', { model, requestMode: 'chat' })), { code: 'ACCOUNT_CHANGED', status: 409, local: true })
    assert.ok(preflightSignal)
    resumeAccountScheduler(accountId)
    await failed
    assert.equal(preflightSignal.aborted, true)
    assert.equal(direct, 0)
    assert.equal(signed, 0)
  } finally { resetAccountScheduler(accountId) }
})

test('an unavailable signer stops locally even when the obsolete fallback policy is requested', async () => {
  let direct = 0, signed = 0
  const bridgeTransport: BridgeTransport = {
    available: async () => false, ensure: async () => false,
    json: async () => { signed++; throw new Error('unavailable') },
    stream: async function* () { signed++; throw new Error('unavailable') },
  }
  const client = new DoubaoClient({ session, identity: { userId: 'u1' }, bridgePolicy: 'fallback', bridgeTransport,
    fetch: async () => { direct++; throw new Error('unsigned request forbidden') },
  })
  await assert.rejects(collect(client.streamWorkChat('hi', { model, requestMode: 'chat' })), error => error instanceof DoubaoError && error.code === 'BRIDGE_UNAVAILABLE' && error.local)
  assert.equal(direct, 0)
  assert.equal(signed, 0)
})

test('background account checks stop locally without launching or asking to restart the desktop client', async () => {
  let preparations = 0, probes = 0, direct = 0, signed = 0
  const bridgeTransport: BridgeTransport = {
    available: async () => { probes++; return false },
    ensure: async () => { preparations++; throw new Error('background checks must not prepare the client') },
    json: async () => { signed++; throw new Error('unavailable') },
    stream: async function* () { signed++; throw new Error('unavailable') },
  }
  const client = new DoubaoClient({ session, identity: { userId: 'u1' }, bridgeTransport, autoRestartRunning: true,
    fetch: async () => { direct++; throw new Error('unsigned request forbidden') },
  })
  await assert.rejects(client.getIdentity(), error => error instanceof DoubaoError && error.code === 'BRIDGE_UNAVAILABLE' && error.local)
  assert.equal(preparations, 0)
  assert.equal(probes, 1)
  assert.equal(direct, 0)
  assert.equal(signed, 0)
})

test('the default bridge preparation bound scales with a longer confirmation timeout', () => {
  const read = (client: DoubaoClient): number => (client as unknown as { bridgePrepareTimeoutMs: number }).bridgePrepareTimeoutMs
  assert.equal(read(new DoubaoClient({ session })), 180_000)
  assert.equal(read(new DoubaoClient({ session, bridgeConfirmTimeoutMs: 45_000 })), 105_000)
  assert.equal(read(new DoubaoClient({ session, bridgeConfirmTimeoutMs: 45_000, bridgePrepareTimeoutMs: 500 })), 500)
  assert.throws(() => new DoubaoClient({ session, bridgeConfirmTimeoutMs: 0 }), { code: 'INVALID_CONFIG' })
})
