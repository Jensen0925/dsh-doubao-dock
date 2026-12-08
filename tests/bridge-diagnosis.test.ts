/**
 * Diagnosing an unavailable signature bridge.
 *
 * The defect this locks down: `bridgeAvailable()` answers one boolean, and every
 * distinct cause reached the user as the same sentence — "打开启用调试端口的官方
 * 客户端后重试". "The client is not running", "the client is running without a
 * debug port", "another program holds port 9222" and "the probe itself failed"
 * need four different user actions, and nothing in the plugin said which one it
 * was. Issue #13 turned into a round of "please send the error details" because
 * of exactly that.
 *
 * The other property under test is that diagnosing stays PASSIVE: a background
 * quota or check-in check must never start, quit or restart the official client,
 * so the probes are reads only. A diagnosis that reaches into the machine from a
 * unit test would also be a real defect, which is why injection is honoured.
 */
import assert from 'node:assert/strict'
import { test } from 'vitest'
import { BridgeUnavailableError, DoubaoClient, DoubaoError } from '../src/doubao/client.js'
import { describeBridgeState, recordBridgeDiagnosis, lastBridgeDiagnosis, type BridgeDiagnosis, type BridgeTransport } from '../src/doubao/bridge.js'
import { publicError } from '../src/service.js'
import type { ModelConfig } from '../src/types.js'

const session = { cookie: 'sessionid=offline-bridge-diagnosis', userAgent: 'Offline', query: { aid: 'offline-app', device_id: 'offline-device' }, capturedAt: '2026-12-06' }
const model: ModelConfig = { id: '9', modelItemKey: '9', name: 'Offline', enabled: true, mode: 'work', source: 'remote', contextWindow: 128000, maxTokens: 8192, images: false, reasoning: false, tools: false, thinking: 'disabled' }

const state = (code: BridgeDiagnosis['code'], extra: Partial<BridgeDiagnosis> = {}): BridgeDiagnosis =>
  ({ port: 9222, portOpen: false, targetFound: false, clientRunning: undefined, clientFound: undefined, code, ...extra })

async function drain(events: AsyncIterable<unknown>): Promise<void> { for await (const _event of events) { /* Drain the generation. */ } }

/** A transport that reports the bridge gone, which is the case under diagnosis. */
function deadBridge(): BridgeTransport {
  return { available: async () => false, ensure: async () => false, json: async () => ({ status: 0, text: '' }), stream: async function* () { /* never reached */ } }
}

test('each cause produces a different sentence the user can act on', () => {
  const notRunning = describeBridgeState(state('client-not-running', { clientFound: true }))
  const notFound = describeBridgeState(state('client-not-running', { clientFound: false }))
  const portOff = describeBridgeState(state('debug-port-off', { clientRunning: true }))
  const foreign = describeBridgeState(state('port-foreign', { portOpen: true }))
  const failed = describeBridgeState(state('probe-failed'))

  // Four causes, four distinct fixes: a single message here was the defect.
  const messages = [notRunning, notFound, portOff, foreign, failed]
  assert.equal(new Set(messages).size, messages.length, 'every cause must read differently')
  // The one that cannot be fixed from inside the plugin says so.
  assert.match(notFound, /DOUBAO_DOCK_CLIENT_PATH/)
  assert.match(portOff, /127\.0\.0\.1:9222/)
  assert.match(foreign, /127\.0\.0\.1:9222/)
  // None of them may claim a request went out when it did not.
  for (const message of messages) assert.doesNotMatch(message, /已发送/)
})

test('the public error keeps the cause instead of flattening it back to one sentence', () => {
  const diagnosed = publicError(new BridgeUnavailableError(state('debug-port-off', { clientRunning: true })))
  assert.equal(diagnosed.code, 'BRIDGE_UNAVAILABLE')
  assert.equal(diagnosed.status, 503)
  assert.match(diagnosed.error, /没有在 127\.0\.0\.1:9222 上开启调试端口/)

  // An undiagnosed throw of the same code still gets the fixed, safe sentence.
  const plain = publicError(new DoubaoError('内部细节不应外泄 http://127.0.0.1:9222/json/list', 'BRIDGE_UNAVAILABLE', 503, undefined, true))
  assert.equal(plain.code, 'BRIDGE_UNAVAILABLE')
  assert.doesNotMatch(plain.error, /内部细节/)
  assert.match(plain.error, /请打开启用调试端口的官方客户端后重试/)
})

test('a chat turn names the cause, and an injected transport never probes the host', async () => {
  const client = new DoubaoClient({
    session, bridge: true, identity: { userId: 'u1' },
    bridgeTransport: deadBridge(),
    bridgeDiagnosis: async () => state('debug-port-off', { clientRunning: true }),
  })
  await assert.rejects(drain(client.streamWorkChat('hello', { model, requestMode: 'chat' })),
    (error: unknown) => error instanceof DoubaoError
      && error.code === 'BRIDGE_UNAVAILABLE'
      && /没有在 127\.0\.0\.1:9222 上开启调试端口/.test(error.message))
})

test('the diagnosis is recorded for the diagnostics report', () => {
  recordBridgeDiagnosis(state('client-not-running', { clientFound: true }))
  const last = lastBridgeDiagnosis()
  assert.ok(last)
  assert.equal(last.state.code, 'client-not-running')
  assert.equal(last.state.clientFound, true)
  // The report needs a timestamp so a stale probe is visible as stale.
  assert.ok(last.at > 0 && last.at <= Date.now())
})

test('an unavailable bridge without a diagnosis keeps the neutral sentence', async () => {
  const client = new DoubaoClient({ session, bridge: true, identity: { userId: 'u1' }, bridgeTransport: deadBridge() })
  await assert.rejects(drain(client.streamWorkChat('hello', { model, requestMode: 'chat' })),
    (error: unknown) => error instanceof DoubaoError
      && error.code === 'BRIDGE_UNAVAILABLE'
      && error.message === '豆包签名桥不可用，请先打开启用调试端口的官方客户端。本轮未发送直连请求。')
})

test('diagnosis is a read: no start, quit or restart is reachable from it', async () => {
  const source = (await import('node:fs')).readFileSync(new URL('../src/doubao/bridge.ts', import.meta.url), 'utf8')
  const block = source.slice(source.indexOf('export async function diagnoseBridge'), source.indexOf('function remember('))
  // The passive contract, asserted on the source because the alternative is a
  // test that actually starts a desktop client.
  for (const forbidden of ['spawn(', 'stopExistingClient', 'launchClient', 'ensure(', 'confirmRestart']) {
    assert.equal(block.includes(forbidden), false, `diagnosis must not call ${forbidden}`)
  }
  // And it must be bounded: an unbounded probe would hang the error path.
  assert.match(block, /BRIDGE_DIAGNOSIS_BUDGET_MS|budgetMs/)
})
