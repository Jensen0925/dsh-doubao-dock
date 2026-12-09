import { test, vi } from 'vitest'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AuthError } from '../src/auth.js'
import { DockService } from '../src/service.js'
import { DockStore } from '../src/store.js'
import type { DoubaoClient } from '../src/doubao/client.js'
import { checkinWithBrowser, getCheckinStatusWithBrowser, type BrowserCheckinOptions, type CheckinBrowserRuntime, type CheckinCdp } from '../src/doubao/browser-checkin.js'
import { DAILY_CHECKIN_GROUP, DOUBAO_ORIGIN, PATHS } from '../src/doubao/protocol.js'

const session = { cookie: 'sessionid=fixture-private; sid_guard=fixture-guard; msToken=fixture-ms; csrf_session_id=fixture-csrf; passport_csrf_token=fixture-passport-csrf', userAgent: 'SavedChrome/9', query: { aid: '497858', device_id: 'do-not-copy-device', runtime_version: 'do-not-copy-runtime', a_bogus: 'do-not-copy-signature' }, capturedAt: '2026-12-01T00:00:00Z' }
const task = (checked: boolean, extra: Record<string, unknown> = {}) => ({ code: 0, data: { campaign_code: DAILY_CHECKIN_GROUP, tasks: [{ campaign_code: 'daily_signin', campaign_group_code: DAILY_CHECKIN_GROUP, daily_checkin: { checked_in_today: checked, reward_status: 3, reward: { reward_amount: 200 }, ...extra } }] } })
const fixtureUaMetadata = { brands: [{ brand: 'Chromium', version: '152' }, { brand: 'Not.A/Brand', version: '24' }, { brand: 'Google Chrome', version: '152' }], platform: 'macOS', platformVersion: '15.0.0', architecture: 'arm', model: '', mobile: false, bitness: '64', fullVersionList: [{ brand: 'Chromium', version: '152.0.0.0' }, { brand: 'Not.A/Brand', version: '24.0.0.0' }, { brand: 'Google Chrome', version: '152.0.0.0' }], wow64: false }
interface FixtureOptions {
  ids?: Array<string | number | undefined>
  before?: unknown
  after?: unknown
  claim?: unknown
  identityHttpStatus?: number
  identityCode?: number
  claimHttpStatus?: number
  afterHttpStatus?: number
  buttons?: number
  duplicate?: boolean
  suppressClaimFinish?: boolean
  suppressConfirmation?: boolean
  rawClaim?: string
  earlyClaim?: boolean
  foreignEvents?: boolean
  hangIdentity?: boolean
  identityDelayMs?: number
  initialContextErrors?: number
  cleanupError?: boolean
  closeOnClick?: boolean
  deferClaim?: boolean
  captureEventErrors?: boolean
  abortOnClick?: AbortController
  abortOnClaim?: AbortController
  abortOnClose?: AbortController
  clickPoint?: { x: unknown; y: unknown }
  buttonOccluded?: boolean
  wrongOrigin?: boolean
  wrongOriginOnce?: boolean
  wrongOriginAtIdentity?: number
  redirectAtNavigation?: number
  transientRedirectAtNavigation?: number
  afterRecovery?: unknown
  pointerFailure?: 'mousePressed' | 'mouseReleased'
  evaluateIdentity?: (expression: string) => Promise<unknown>
}
function fixture(options: FixtureOptions = {}) {
  const commands: Array<{ method: string; params: Record<string, unknown>; sessionId?: string; timeoutMs?: number }> = []
  const bodies = new Map<string, string>()
  const eventErrors: unknown[] = []
  let identities = 0, clicks = 0, allowed = 0, blocked = 0, closed = 0, browserClosed = false, count = 0, navigations = 0, wrongOriginChecks = 0, pageReadyChecks = 0
  const result = (value: unknown) => ({ result: { value } })
  const emit = (method: string, params: Record<string, unknown>, pageSession = 'owned-page') => {
    try { cdp.onEvent?.({ method, params, sessionId: pageSession }) }
    catch (error) { if (!options.captureEventErrors) throw error; eventErrors.push(error) }
  }
  const response = (id: string, payload: unknown, status = 200, raw?: string) => {
    bodies.set(id, raw ?? JSON.stringify(payload))
    emit('Network.responseReceived', { requestId: id, response: { status } })
    emit('Network.loadingFinished', { requestId: id })
  }
  const activity = (payload: unknown, status = 200) => {
    const id = `activity-${++count}`
    emit('Network.requestWillBeSent', { requestId: id, request: { method: 'POST', url: `${DOUBAO_ORIGIN}${PATHS.campaign}?dynamic=private`, postData: JSON.stringify({ campaign_group_code: DAILY_CHECKIN_GROUP }) } })
    response(id, payload, status)
  }
  const claim = (id = 'claim-1') => {
    const request = { method: 'POST', url: `${DOUBAO_ORIGIN}${PATHS.checkin}?a_bogus=fixture-private`, postData: JSON.stringify({ scene: DAILY_CHECKIN_GROUP }) }
    emit('Network.requestWillBeSent', { requestId: id, request })
    emit('Fetch.requestPaused', { requestId: `fetch-${id}`, networkId: id, request })
  }
  const cdp: CheckinCdp = {
    async call(method, params = {}, sessionId, timeoutMs = 5000) {
      commands.push({ method, params, sessionId, timeoutMs })
      if (method === 'Browser.getVersion') return { product: 'Chrome/152.0.0.0', userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/152.0.0.0 Safari/537.36' }
      if (method === 'Page.navigate') {
        navigations++
        pageReadyChecks = 0
        if (options.foreignEvents) {
          emit('Network.requestWillBeSent', { requestId: 'foreign', request: { method: 'POST', url: `${DOUBAO_ORIGIN}${PATHS.campaign}`, postData: JSON.stringify({ campaign_group_code: DAILY_CHECKIN_GROUP }) } }, 'foreign-page')
          emit('Network.responseReceived', { requestId: 'foreign', response: { status: 401 } }, 'foreign-page')
          emit('Network.loadingFinished', { requestId: 'foreign' }, 'foreign-page')
        }
        activity(navigations === 3 && options.afterRecovery ? options.afterRecovery : options.before ?? task(false))
        if (options.earlyClaim) claim('early')
        return {}
      }
      if (method === 'Network.getResponseBody') return { body: bodies.get(String(params.requestId)), base64Encoded: false }
      if (method === 'Fetch.failRequest') { blocked++; return {} }
      if (method === 'Fetch.continueRequest') {
        allowed++
        if (options.abortOnClaim) { options.abortOnClaim.abort(); return {} }
        if (!options.suppressClaimFinish) response('claim-1', options.claim ?? { code: 0, data: { checked_in: true, idempotent: false, reward_status: 3, reward_amount: 200 } }, options.claimHttpStatus ?? 200, options.rawClaim)
        if (!options.suppressConfirmation) activity(options.after ?? task(true), options.afterHttpStatus)
        return {}
      }
      if (method === 'Input.dispatchMouseEvent') {
        if (params.type === options.pointerFailure) throw new Error('fixture-private pointer transport failure')
        if (params.type !== 'mouseReleased') return {}
        clicks++
        if (options.closeOnClick) { browserClosed = true; return {} }
        if (options.abortOnClick) { options.abortOnClick.abort(); return {} }
        if (options.deferClaim) setTimeout(() => claim(), 0)
        else { claim(); if (options.duplicate) claim('claim-2') }
        return {}
      }
      if (method === 'Runtime.evaluate') {
        const expression = String(params.expression)
        if (expression.includes('await fetch(')) {
          const identityNumber = ++identities
          const identityResult = async () => {
            if (options.evaluateIdentity) return result(await options.evaluateIdentity(expression))
            if (options.hangIdentity) return new Promise<Record<string, unknown>>(() => {})
            const values = options.ids ?? ['fixture-user']
            if (identityNumber === options.wrongOriginAtIdentity) return result({ wrongOrigin: true })
            const userId = values[Math.min(identityNumber - 1, values.length - 1)]
            return result({ httpStatus: options.identityHttpStatus ?? 200, code: options.identityCode ?? 0, accountCode: 0, userId })
          }
          if (options.identityDelayMs && identityNumber === 1) {
            return await new Promise<Record<string, unknown>>((resolve, reject) => {
              let settled = false
              const timeout = setTimeout(() => {
                settled = true
                reject(new AuthError('读取登录浏览器超时。', 'BROWSER_TIMEOUT', 504))
              }, timeoutMs)
              setTimeout(() => {
                if (settled) return
                clearTimeout(timeout)
                Promise.resolve(identityResult()).then(resolve, reject)
              }, options.identityDelayMs)
            })
          }
          return identityResult()
        }
        if (expression.includes('navigator.userAgentData')) return result(fixtureUaMetadata)
        if (expression.includes('ready:document.readyState')) {
          if (options.initialContextErrors && options.initialContextErrors-- > 0) throw new AuthError('execution context changed', 'BROWSER_PROTOCOL')
          const wrongOrigin = options.redirectAtNavigation === navigations || options.transientRedirectAtNavigation === navigations && pageReadyChecks++ < 2
          return result({ ready: true, activityPage: !wrongOrigin, wrongOrigin })
        }
        if (expression.includes('querySelectorAll')) {
          assert.ok(!expression.includes('.click()'), 'script clicks must never submit the claim')
          if (options.wrongOrigin || options.wrongOriginOnce && wrongOriginChecks++ === 0) return result({ wrongOrigin: true })
          if (!expression.includes('getBoundingClientRect')) return result({ count: options.buttons ?? 1 })
          if (options.buttonOccluded) return result({ blocked: true })
          return result({ count: options.buttons ?? 1, ...(options.clickPoint ?? { x: 640, y: 450 }) })
        }
        throw new Error('unexpected expression')
      }
      return {}
    },
  }
  const runtime: CheckinBrowserRuntime = { cdp, sessionId: 'owned-page', targetId: 'owned-target', isClosed: () => browserClosed, close: async () => { closed++; options.abortOnClose?.abort(); if (options.cleanupError) throw new Error('fixture-private cleanup path') } }
  const run = (extra: Partial<BrowserCheckinOptions> = {}) => checkinWithBrowser({ session, expectedUserId: 'fixture-user', directory: '/never-open-a-real-profile', timeoutMs: 1500, launch: async () => runtime, ...extra })
  const read = (extra: Partial<BrowserCheckinOptions> = {}) => getCheckinStatusWithBrowser({ session, expectedUserId: 'fixture-user', directory: '/never-open-a-real-profile', timeoutMs: 1500, launch: async () => runtime, ...extra })
  return { run, read, commands, eventErrors, stats: () => ({ identities, clicks, allowed, blocked, closed }) }
}
function errorCode(code: string) { return (error: unknown) => error instanceof AuthError && error.code === code && !error.message.includes('fixture-private') && !error.message.includes('a_bogus') }

function executeIdentity(expression: string, response: unknown, fetcher: (url: string, options: { signal: AbortSignal }) => Promise<unknown> = async () => response) {
  return vm.runInNewContext(expression, {
    location: { origin: DOUBAO_ORIGIN, pathname: '/pc/agent-explore' },
    fetch: fetcher, TextDecoder, AbortController, setTimeout, clearTimeout,
  }) as Promise<unknown>
}

test('the real renderer identity expression stops at the byte limit and cancels without awaiting cleanup', async () => {
  let reads = 0, cancelled = 0, released = 0
  const bytes = new TextEncoder().encode('界'.repeat(180_000))
  const f = fixture({ evaluateIdentity: expression => executeIdentity(expression, {
    status: 200,
    text: async () => '界'.repeat(360_000),
    body: { getReader: () => ({
      read: async () => { reads++; return { done: false, value: bytes } },
      cancel: () => { cancelled++; return new Promise(() => {}) },
      releaseLock: () => { released++ },
    }) },
  }) })
  await assert.rejects(f.read(), errorCode('CHECKIN_UPSTREAM_ERROR'))
  assert.equal(reads, 2, 'two 540,000-byte chunks exceed 1 MiB even though they contain fewer than 1 MiB characters')
  assert.equal(cancelled, 1)
  assert.equal(released, 1)
  assert.equal(f.stats().allowed, 0)
  assert.equal(f.stats().closed, 1)
})

test('account identity CDP evaluation accepts a response slower than the default command timeout', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    const f = fixture({ identityDelayMs: 6000 })
    const pending = f.read({ timeoutMs: 20_000 })
    await vi.advanceTimersByTimeAsync(6000)
    assert.deepEqual(await pending, { status: 'pending', message: '今日尚未签到。' })
    const identityCall = f.commands.find(command => command.method === 'Runtime.evaluate' && String(command.params.expression).includes('await fetch('))
    assert.equal(identityCall?.timeoutMs, 11_000)
    assert.equal(f.stats().allowed, 0)
    assert.equal(f.stats().closed, 1)
  } finally { vi.useRealTimers() }
})

test('account identity fetch has its own deadline and reports a retryable timeout', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    const f = fixture({ evaluateIdentity: expression => executeIdentity(expression, undefined, (_url, options) => new Promise((_resolve, reject) => {
      options.signal.addEventListener('abort', () => reject(new Error('request aborted')), { once: true })
    })) })
    const pending = assert.rejects(f.read({ timeoutMs: 20_000 }), errorCode('TIMEOUT'))
    await vi.advanceTimersByTimeAsync(10_000)
    await pending
    assert.equal(f.stats().allowed, 0)
    assert.equal(f.stats().closed, 1)
  } finally { vi.useRealTimers() }
})

test('the real renderer identity expression decodes split UTF-8 and BOM at the exact byte limit', async () => {
  const expectedUserId = '测试账号'
  const json = '\ufeff' + JSON.stringify({ code: 0, data: { user_id_str: expectedUserId } })
  const encoded = new TextEncoder().encode(json)
  const padding = new Uint8Array(1_048_576 - encoded.byteLength).fill(32)
  const bytes = new Uint8Array(1_048_576)
  bytes.set(encoded); bytes.set(padding, encoded.byteLength)
  const chunks = [bytes.subarray(0, 1), bytes.subarray(1, 2), ...Array.from(bytes.subarray(2, encoded.byteLength), byte => Uint8Array.of(byte)), padding]
  let reads = 0, cancelled = 0, released = 0
  const f = fixture({ evaluateIdentity: expression => executeIdentity(expression, {
    status: 200,
    text: async () => new TextDecoder().decode(bytes),
    body: { getReader: () => ({
      read: async () => reads < chunks.length ? { done: false, value: chunks[reads++] } : { done: true },
      cancel: async () => { cancelled++ },
      releaseLock: () => { released++ },
    }) },
  }) })
  assert.deepEqual(await f.read({ expectedUserId }), { status: 'pending', message: '今日尚未签到。' })
  assert.equal(reads, chunks.length)
  assert.equal(cancelled, 0)
  assert.equal(released, 1)
})

test.for([
  { before: task(false), expected: { status: 'pending', message: '今日尚未签到。' } },
  { before: task(true), expected: { status: 'already', reward: 200 } },
  { before: { code: 0, data: { campaign_code: DAILY_CHECKIN_GROUP, tasks: [] } }, expected: { status: 'unavailable', message: '豆包当前未向该账号提供每日签到活动。' } },
])('read-only browser checks return the official state without claiming: $expected.status', async ({ before, expected }) => {
  const f = fixture({ before, buttons: 0 })
  let submitted = 0
  assert.deepEqual(await f.read({ onClaimSubmitted: () => { submitted++ } }), expected)
  assert.deepEqual(f.stats(), { identities: 1, clicks: 0, allowed: 0, blocked: 0, closed: 1 })
  assert.equal(submitted, 0)
  assert.ok(!f.commands.some(command => command.method === 'Input.dispatchMouseEvent'))
  assert.ok(!f.commands.some(command => command.method === 'Runtime.evaluate' && String(command.params.expression).includes('querySelectorAll')))
  assert.ok(f.commands.some(command => command.method === 'Fetch.enable'), 'claim interception remains active during observation')
})

test('read-only browser checks block unsolicited claims without invoking the submission callback', async () => {
  const f = fixture({ earlyClaim: true })
  let submitted = 0
  assert.deepEqual(await f.read({ onClaimSubmitted: () => { submitted++ } }), { status: 'pending', message: '今日尚未签到。' })
  assert.deepEqual(f.stats(), { identities: 1, clicks: 0, allowed: 0, blocked: 2, closed: 1 })
  assert.equal(submitted, 0)
  assert.ok(!f.commands.some(command => command.method === 'Fetch.continueRequest'))
})

test('read-only browser checks reject reward failure and unconfirmed activity data', async () => {
  for (const [before, code] of [
    [task(true, { reward_status: 4 }), 'CHECKIN_REWARD_FAILED'],
    [{ code: 0, data: { campaign_code: DAILY_CHECKIN_GROUP, tasks: [{ campaign_code: 'daily_signin', daily_checkin: {} }] } }, 'CHECKIN_UNCONFIRMED'],
    [{ code: 0, data: { campaign_code: 'another-campaign', tasks: [] } }, 'CHECKIN_UNCONFIRMED'],
  ] as const) {
    const f = fixture({ before })
    await assert.rejects(f.read(), errorCode(code))
    assert.equal(f.stats().clicks, 0)
    assert.equal(f.stats().allowed, 0)
    assert.equal(f.stats().closed, 1)
  }
})

test('read-only browser checks bind observed activity to the selected account identity', async () => {
  for (const [ids, code] of [
    [['another-user'], 'ACCOUNT_CHANGED'],
    [[undefined], 'IDENTITY_UNCONFIRMED'],
  ] as const) {
    const f = fixture({ ids: [...ids], before: task(true) })
    await assert.rejects(f.read(), errorCode(code))
    assert.equal(f.stats().allowed, 0)
    assert.equal(f.stats().clicks, 0)
    assert.equal(f.stats().closed, 1)
  }
})

test('browser check-in uses the selected browser identity, one official signed request and confirmed activity', async () => {
  const f = fixture({ foreignEvents: true })
  assert.deepEqual(await f.run(), { status: 'success', reward: 200 })
  assert.deepEqual(f.stats(), { identities: 3, clicks: 1, allowed: 1, blocked: 0, closed: 1 })
  const ua = f.commands.find(command => command.method === 'Emulation.setUserAgentOverride')!
  assert.equal(ua.sessionId, 'owned-page')
  assert.equal(ua.params.userAgent, 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/152.0.0.0 Safari/537.36 SamanthaDoubao/2.38.18')
  assert.deepEqual(ua.params.userAgentMetadata, fixtureUaMetadata)
  assert.deepEqual(f.commands.filter(command => command.method === 'Page.navigate').map(command => command.params.url), [`${DOUBAO_ORIGIN}/pc/agent-explore?enter_method=fixed_entry`, `${DOUBAO_ORIGIN}/pc/agent-explore?enter_method=fixed_entry`])
  assert.equal(f.commands.find(command => command.method === 'Page.navigate')?.params.url, `${DOUBAO_ORIGIN}/pc/agent-explore?enter_method=fixed_entry`)
  assert.ok(!JSON.stringify(f.commands).includes('do-not-copy-'))
  const network = f.commands.find(command => command.method === 'Network.enable')!
  assert.deepEqual(network.params, { maxTotalBufferSize: 10_000_000, maxResourceBufferSize: 2_000_000, enableDurableMessages: true })
  const cookies = f.commands.find(command => command.method === 'Network.setCookies')!.params.cookies as Array<Record<string, unknown>>
  assert.ok(cookies.every(cookie => cookie.domain === '.doubao.com' && cookie.path === '/' && !('url' in cookie) && cookie.secure === true), 'session cookies must retain the verified Doubao domain scope')
  assert.ok(cookies.filter(cookie => /^(sessionid|sid_guard)$/.test(String(cookie.name))).every(cookie => cookie.httpOnly === true))
  assert.ok(cookies.filter(cookie => /^(msToken|csrf_session_id|passport_csrf_token)$/.test(String(cookie.name))).every(cookie => cookie.httpOnly === false))
  const forwarded = f.commands.find(command => command.method === 'Fetch.continueRequest')!
  assert.deepEqual(forwarded.params, { requestId: 'fetch-claim-1' }, 'never changes SDK URL, body, headers or signature')
  assert.equal(f.commands.filter(command => command.method === 'Network.getResponseBody' && command.params.requestId === 'foreign').length, 0)
  const pointer = f.commands.filter(command => command.method === 'Input.dispatchMouseEvent')
  assert.deepEqual(pointer.map(command => command.params), [
    { type: 'mouseMoved', x: 640, y: 450 },
    { type: 'mousePressed', x: 640, y: 450, button: 'left', buttons: 1, clickCount: 1 },
    { type: 'mouseReleased', x: 640, y: 450, button: 'left', buttons: 0, clickCount: 1 },
  ])
  assert.ok(pointer.every(command => command.sessionId === 'owned-page'))
})

test('the only SDK write may arrive after the native mouse release has returned', async () => {
  const f = fixture({ deferClaim: true })
  assert.deepEqual(await f.run(), { status: 'success', reward: 200 })
  assert.equal(f.stats().clicks, 1); assert.equal(f.stats().allowed, 1); assert.equal(f.stats().closed, 1)
})

test('navigation context replacement during initial page readiness is retried', async () => {
  const f = fixture({ initialContextErrors: 2 })
  assert.deepEqual(await f.run(), { status: 'success', reward: 200 })
  assert.equal(f.stats().clicks, 1); assert.equal(f.stats().allowed, 1); assert.equal(f.stats().closed, 1)
})

test('a confirmed reward stays confirmed and reports a temporary-profile cleanup issue', async () => {
  const f = fixture({ cleanupError: true })
  const result = await f.run()
  assert.equal(result.status, 'success'); assert.equal(result.reward, 200)
  assert.match(result.message ?? '', /结果已确认.*清理失败/)
  assert.equal(f.stats().clicks, 1); assert.equal(f.stats().allowed, 1); assert.equal(f.stats().closed, 1)
})

test('already signed in and unavailable activity never submit or click', async () => {
  for (const before of [task(true), { code: 0, data: { campaign_code: DAILY_CHECKIN_GROUP, tasks: [] } }]) {
    const f = fixture({ before })
    const result = await f.run()
    assert.equal(result.status, 'data' in before && before.data.tasks.length ? 'already' : 'unavailable')
    assert.equal(f.stats().clicks, 0); assert.equal(f.stats().allowed, 0); assert.equal(f.stats().closed, 1)
  }
})

test('missing expected identity fails before launching; missing, unsafe or mismatched browser identity fails closed', async () => {
  const f = fixture()
  let launches = 0
  await assert.rejects(f.run({ expectedUserId: undefined, launch: async () => { launches++; throw Error('never') } }), errorCode('IDENTITY_INCOMPLETE'))
  assert.equal(launches, 0)
  for (const ids of [[undefined], ['different-user'], [Number.MAX_SAFE_INTEGER + 1], ['fixture-user', 'switched-before-click'], ['fixture-user', 'fixture-user', 'switched-after-claim']]) {
    const f = fixture({ ids })
    await assert.rejects(f.run(), errorCode(ids[0] === undefined || typeof ids[0] === 'number' ? 'IDENTITY_UNCONFIRMED' : 'ACCOUNT_CHANGED'))
    assert.equal(f.stats().allowed, ids.length === 3 ? 1 : 0)
    assert.equal(f.stats().closed, 1)
  }
})

test('early user clicks are blocked and duplicate requests never produce a second claim', async () => {
  const early = fixture({ earlyClaim: true })
  await assert.rejects(early.run(), errorCode('CHECKIN_UNCONFIRMED'))
  assert.equal(early.stats().allowed, 0); assert.equal(early.stats().blocked, 1); assert.equal(early.stats().closed, 1)
  const duplicate = fixture({ duplicate: true })
  assert.equal((await duplicate.run()).status, 'success')
  assert.equal(duplicate.stats().allowed, 1); assert.equal(duplicate.stats().blocked, 1); assert.equal(duplicate.stats().clicks, 1)
})

test('the submission barrier is persisted once before releasing the only valid claim', async () => {
  const f = fixture({ duplicate: true })
  let barriers = 0
  assert.equal((await f.run({ onClaimSubmitted: () => {
    barriers++
    assert.equal(f.stats().allowed, 0)
    assert.equal(f.commands.some(command => command.method === 'Fetch.continueRequest'), false)
  } })).status, 'success')
  assert.equal(barriers, 1)
  assert.equal(f.stats().allowed, 1); assert.equal(f.stats().blocked, 1); assert.equal(f.stats().closed, 1)
})

test('a failed submission barrier blocks the claim and never exposes the storage error', async () => {
  const f = fixture()
  let barriers = 0
  await assert.rejects(f.run({ onClaimSubmitted: () => {
    barriers++
    assert.equal(f.stats().allowed, 0)
    throw new Error('fixture-private storage directory')
  } }), errorCode('CHECKIN_PERSIST_FAILED'))
  assert.equal(barriers, 1)
  assert.equal(f.stats().allowed, 0); assert.equal(f.stats().blocked, 1); assert.equal(f.stats().closed, 1)
  assert.equal(f.commands.some(command => command.method === 'Fetch.continueRequest'), false)
})

test.each([[false, false], [false, true], [true, false], [true, true]])('cancelling inside the submission barrier leaves the paused claim blocked without event errors (deferred: %s, throws: %s)', async (deferClaim, throwAfterAbort) => {
  const controller = new AbortController(), f = fixture({ deferClaim, captureEventErrors: true })
  let barriers = 0
  await assert.rejects(f.run({ signal: controller.signal, onClaimSubmitted: () => {
    barriers++
    controller.abort()
    if (throwAfterAbort) throw new Error('fixture-private cancellation detail')
  } }), errorCode('ABORTED'))
  assert.equal(barriers, 1)
  assert.deepEqual(f.eventErrors, [], 'a CDP event must not throw after the parent signal is cancelled')
  assert.equal(f.stats().clicks, 1); assert.equal(f.stats().allowed, 0); assert.equal(f.stats().closed, 1)
  assert.equal(f.commands.some(command => command.method === 'Fetch.continueRequest' || command.method === 'Fetch.failRequest'), false, 'the cancelled run closes its paused request without dispatching another CDP command')
})

test('ambiguous visible buttons fail without any write', async () => {
  const f = fixture({ buttons: 2 })
  await assert.rejects(f.run(), (error: unknown) => errorCode('CHECKIN_BUTTON_UNCONFIRMED')(error) && error instanceof AuthError && error.message.includes('2 个'))
  assert.equal(f.stats().allowed, 0); assert.equal(f.stats().clicks, 0); assert.equal(f.stats().closed, 1)
})

test('unexpected navigation before button confirmation has a distinct error and never clicks', async () => {
  const f = fixture({ wrongOrigin: true })
  await assert.rejects(f.run(), errorCode('CHECKIN_PAGE_CHANGED'))
  assert.equal(f.commands.filter(command => command.method === 'Input.dispatchMouseEvent').length, 0)
  assert.equal(f.stats().allowed, 0); assert.equal(f.stats().clicks, 0); assert.equal(f.stats().closed, 1)
})

test('a transient page redirect is recovered by one fresh official activity read', async () => {
  const f = fixture({ wrongOriginOnce: true })
  assert.deepEqual(await f.run(), { status: 'success', reward: 200 })
  assert.equal(f.commands.filter(command => command.method === 'Page.navigate').length, 3)
  assert.equal(f.stats().clicks, 1); assert.equal(f.stats().allowed, 1); assert.equal(f.stats().closed, 1)
})

test('a redirect during the pre-click identity check is recovered before the only click', async () => {
  const f = fixture({ wrongOriginAtIdentity: 2 })
  assert.deepEqual(await f.run(), { status: 'success', reward: 200 })
  assert.equal(f.commands.filter(command => command.method === 'Page.navigate').length, 3)
  assert.equal(f.stats().clicks, 1); assert.equal(f.stats().allowed, 1); assert.equal(f.stats().closed, 1)
})

test.each([1, 2, 3])('a transient redirect during navigation %i settles before the only click', async navigation => {
  const f = fixture({ transientRedirectAtNavigation: navigation, wrongOriginOnce: navigation === 3 })
  assert.deepEqual(await f.run(), { status: 'success', reward: 200 })
  assert.equal(f.commands.filter(command => command.method === 'Page.navigate').length, navigation === 3 ? 3 : 2)
  assert.equal(f.stats().clicks, 1); assert.equal(f.stats().allowed, 1); assert.equal(f.stats().closed, 1)
})

test.each([1, 2, 3])('a persistent redirect during navigation %i waits for the page deadline and never clicks', async navigation => {
  vi.useFakeTimers()
  try {
    const f = fixture({ redirectAtNavigation: navigation, wrongOriginOnce: navigation === 3 })
    let settled = false
    const pending = f.run({ timeoutMs: 20_000 })
    void pending.then(() => { settled = true }, () => { settled = true })
    const rejected = assert.rejects(pending, errorCode(navigation === 3 ? 'CHECKIN_PAGE_CHANGED' : 'BROWSER_NAVIGATION_FAILED'))
    await vi.advanceTimersByTimeAsync(9_900)
    assert.equal(settled, false, 'an intermediate document must not end the page readiness window early')
    await vi.advanceTimersByTimeAsync(100)
    await rejected
    assert.equal(f.commands.filter(command => command.method === 'Page.navigate').length, navigation)
    assert.equal(f.commands.filter(command => command.method === 'Input.dispatchMouseEvent').length, 0)
    assert.equal(f.stats().allowed, 0); assert.equal(f.stats().closed, 1)
  } finally { vi.useRealTimers() }
})

test('activity state is refreshed after page recovery before any click', async () => {
  const f = fixture({ wrongOriginOnce: true, afterRecovery: task(true) })
  assert.deepEqual(await f.run(), { status: 'already', reward: 200 })
  assert.equal(f.stats().clicks, 0); assert.equal(f.stats().allowed, 0); assert.equal(f.stats().closed, 1)
})

test('occluded buttons and invalid click coordinates never send pointer input or claims', async () => {
  for (const options of [{ buttonOccluded: true }, ...[{ x: -1, y: 450 }, { x: 640, y: NaN }, { x: '640', y: 450 }].map(clickPoint => ({ clickPoint }))]) {
    const f = fixture(options)
    await assert.rejects(f.run(), errorCode('CHECKIN_BUTTON_UNCONFIRMED'))
    assert.equal(f.commands.filter(command => command.method === 'Input.dispatchMouseEvent').length, 0)
    assert.equal(f.stats().allowed, 0); assert.equal(f.stats().closed, 1)
  }
})

test('uncertain native pointer delivery never retries the click', async () => {
  for (const pointerFailure of ['mousePressed', 'mouseReleased'] as const) {
    const f = fixture({ pointerFailure })
    await assert.rejects(f.run(), errorCode('BROWSER_PROTOCOL'))
    assert.equal(f.commands.filter(command => command.method === 'Input.dispatchMouseEvent' && command.params.type === pointerFailure).length, 1)
    assert.equal(f.stats().allowed, 0); assert.equal(f.stats().closed, 1)
  }
})

test('malformed, failed, pending or unconfirmed claim responses never imply success or retry', async () => {
  for (const options of [
    { claim: { code: 0, data: {} } },
    { claim: { code: 0, data: { checked_in: true, reward_status: 3, reward_amount: 200 } } },
    { claim: { code: 0, data: { checked_in: true, reward_status: 1 } } },
    { claim: { code: 0, data: { checked_in: true, reward_status: 4 } } },
    { after: task(false) },
    { after: task(true, { reward_status: 4 }) },
    { rawClaim: '<html>fixture-private</html>' },
    { suppressClaimFinish: true },
    { suppressConfirmation: true },
  ]) {
    const f = fixture(options)
    await assert.rejects(f.run({ timeoutMs: 150 }), errorCode('CHECKIN_UNCONFIRMED'))
    assert.equal(f.stats().allowed, 1); assert.equal(f.stats().clicks, 1); assert.equal(f.stats().closed, 1)
  }
})

test('risk control and expired sessions use stable sanitized errors and close the owned browser', async () => {
  for (const [code, expected] of [[710022004, 'RISK_CONTROL'], [710012001, 'SESSION_EXPIRED'], [710010702, 'CHECKIN_UPSTREAM_ERROR']] as const) {
    const f = fixture({ claim: { code, msg: 'fixture-private' } })
    await assert.rejects(f.run(), errorCode(expected))
    assert.equal(f.stats().allowed, 1); assert.equal(f.stats().closed, 1)
  }
})

test('parent abort, browser close, timeout and launch failure do not leak or retry', async () => {
  const before = new AbortController(); before.abort()
  const f = fixture()
  await assert.rejects(f.run({ signal: before.signal }), errorCode('ABORTED'))
  assert.equal(f.stats().closed, 0)
  const controller = new AbortController(), pending = fixture({ hangIdentity: true })
  const run = pending.run({ signal: controller.signal })
  setTimeout(() => controller.abort(), 10)
  await assert.rejects(run, errorCode('ABORTED'))
  assert.equal(pending.stats().closed, 1); assert.equal(pending.stats().allowed, 0)
  const onClick = new AbortController(), cancelled = fixture({ abortOnClick: onClick })
  await assert.rejects(cancelled.run({ signal: onClick.signal }), errorCode('ABORTED'))
  assert.equal(cancelled.stats().clicks, 1); assert.equal(cancelled.stats().closed, 1)
  const closed = fixture({ closeOnClick: true })
  await assert.rejects(closed.run(), errorCode('BROWSER_CLOSED'))
  assert.equal(closed.stats().clicks, 1); assert.equal(closed.stats().closed, 1)
  const timed = fixture({ buttons: 0 })
  await assert.rejects(timed.run({ timeoutMs: 20 }), errorCode('TIMEOUT'))
  assert.equal(timed.stats().allowed, 0); assert.equal(timed.stats().closed, 1)
  await assert.rejects(f.run({ launch: async () => { throw new Error('fixture-private URL=a_bogus') } }), errorCode('BROWSER_PROTOCOL'))
})

test.each([false, true])('cancelling a forwarded claim preserves the unconfirmed outcome even when cleanup fails: %s', async cleanupError => {
  const controller = new AbortController(), f = fixture({ abortOnClaim: controller, cleanupError })
  await assert.rejects(f.run({ signal: controller.signal }), error => {
    assert.ok(errorCode('CHECKIN_UNCONFIRMED')(error))
    assert.match((error as AuthError).message, /勿重复提交/)
    if (cleanupError) assert.match((error as AuthError).message, /清理失败/)
    return true
  })
  assert.equal(controller.signal.aborted, true)
  assert.equal(f.stats().clicks, 1); assert.equal(f.stats().allowed, 1); assert.equal(f.stats().closed, 1)
})

test.each([false, true])('cancelling during browser cleanup preserves an already confirmed reward: %s', async cleanupError => {
  const controller = new AbortController(), f = fixture({ abortOnClose: controller, cleanupError })
  const result = await f.run({ signal: controller.signal })
  assert.equal(result.status, 'success'); assert.equal(result.reward, 200)
  if (cleanupError) assert.match(result.message ?? '', /结果已确认.*清理失败/)
  assert.equal(controller.signal.aborted, true)
  assert.equal(f.stats().identities, 3)
  assert.equal(f.stats().clicks, 1); assert.equal(f.stats().allowed, 1); assert.equal(f.stats().closed, 1)
})


test('upstream errors identify the failed phase and numeric status without exposing response data', async () => {
  const cases: Array<{ options: FixtureOptions; phase: string; http: number; claims: number }> = [
    { options: { identityHttpStatus: 503, identityCode: 710010702 }, phase: '核验签到账号', http: 503, claims: 0 },
    { options: { before: { code: 710010702, msg: 'fixture-private' } }, phase: '读取签到活动', http: 200, claims: 0 },
    { options: { claimHttpStatus: 502, claim: { code: 710010702, msg: 'fixture-private' } }, phase: '提交签到', http: 502, claims: 1 },
    { options: { after: { code: 710010702, msg: 'fixture-private' } }, phase: '确认签到结果', http: 200, claims: 1 },
  ]
  for (const { options, phase, http, claims } of cases) {
    const f = fixture(options)
    await assert.rejects(f.run(), error => {
      assert.ok(errorCode('CHECKIN_UPSTREAM_ERROR')(error))
      const message = (error as AuthError).message
      assert.ok(message.includes(`${phase}失败`))
      assert.ok(message.includes(`HTTP ${http}`))
      assert.ok(message.includes('上游错误码 710010702'))
      assert.ok(message.includes(claims ? '先在豆包官方页面核对签到和奖励结果' : '尚未提交领取请求'))
      return true
    })
    assert.equal(f.stats().allowed, claims)
    assert.equal(f.stats().closed, 1)
  }
})

test('missing or unsafe business codes never expose arbitrary upstream content or imply success', async () => {
  for (const code of [undefined, 'fixture-private', -1, Number.MAX_SAFE_INTEGER + 1]) {
    const f = fixture({ claim: { code, msg: 'fixture-private', data: { checked_in: true, reward_status: 3 } } })
    await assert.rejects(f.run(), error => {
      assert.ok(errorCode('CHECKIN_UPSTREAM_ERROR')(error))
      assert.ok((error as AuthError).message.includes('提交签到失败（HTTP 200'))
      assert.ok(!(error as AuthError).message.includes(`上游错误码 ${code}`))
      return true
    })
    assert.equal(f.stats().allowed, 1)
    assert.equal(f.stats().closed, 1)
  }
})

test.for(['claim','verification'] as const)('a real browser %s HTTP 500 after forwarding cannot erase the persisted claim review barrier',async(phase,t)=>{
 vi.useFakeTimers({toFake:['Date'],now:new Date('2026-12-07T01:00:00Z')})
 const directory=mkdtempSync(join(tmpdir(),'doubao-browser-review-barrier-')),store=new DockStore(directory)
 const {id}=store.saveSession(session,{userId:'fixture-user'},'Offline','browser')
 let allowed=0
 const service=new DockService({store,createClient:()=>({getQuota:async()=>({windows:[],updatedAt:new Date().toISOString()})}) as unknown as DoubaoClient,
   checkinBrowser:async options=>{
     const browser=fixture(phase==='claim'?{claimHttpStatus:500,claim:{code:999999},suppressConfirmation:true}:{afterHttpStatus:500,after:{code:999999}})
     try{return await browser.run(options)}finally{allowed+=browser.stats().allowed}
   },
 })
 t.onTestFinished(async()=>{await service.dispose();vi.useRealTimers();rmSync(directory,{recursive:true,force:true})})
 await service.dispatch('POST','/checkin/settings',{enabled:true});await service.runAutoCheckin()
 assert.equal(allowed,1)
 assert.equal(store.snapshot().checkins[id].code,'CHECKIN_UNCONFIRMED')
 assert.equal(new DockStore(directory).snapshot().checkins[id].code,'CHECKIN_UNCONFIRMED')
 vi.setSystemTime(new Date('2026-12-07T02:00:00Z'));await service.runAutoCheckin()
 assert.equal(allowed,1,'an uncertain claim remains blocked even after the ordinary retry interval')
})
