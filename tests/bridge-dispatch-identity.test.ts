import assert from 'node:assert/strict'
import { createContext, runInContext } from 'node:vm'
import { afterEach, test, vi } from 'vitest'
import { BridgeIdentityError, bridgeJson, bridgeStream, liveBridge, pickTarget } from '../src/doubao/bridge.js'
import { DoubaoClient, type WorkStreamEvent } from '../src/doubao/client.js'
import { PATHS } from '../src/doubao/protocol.js'
import type { ModelConfig } from '../src/types.js'

afterEach(() => vi.unstubAllGlobals())

const expectedUserId = 'private-selected-account'
const identity = (userId: unknown = expectedUserId, fields: Record<string, unknown> = {}) => ({ code: 0, data: { user_id_str: userId, name: '页面账号', error_code: 0 }, ...fields })
const businessUrl = `https://www.doubao.com${PATHS.quota}?aid=fixture-app`

/** The real page program runs in the target associated with this CDP socket. */
function fixture(pageFetch: typeof fetch, pageUrl = 'doubao://doubao-chat', targetUrl = 'doubao://doubao-chat') {
  const sockets: Socket[] = []
  let discoveries = 0
  let cookie = 'sessionid=offline-lease-account; sid_tt=offline-lease-account; uid_tt=offline-lease-user'
  let interception = false, requestSequence = 0, stripBusinessMarker = false, disconnectBeforeBusiness = false
  const wireRequests: Array<{ url: string; headers: Record<string, string> }> = []
  const pending = new Map<string, { url: string; init?: RequestInit; resolve: (response: Response) => void; reject: (error: Error) => void }>()
  const networkFetch: typeof fetch = async (url, init) => {
    if (disconnectBeforeBusiness && new URL(String(url)).pathname !== PATHS.identity) {
      sockets.at(-1)!.close()
      throw new Error('private transport disconnected before interception')
    }
    if (!interception) return pageFetch(url, init)
    const requestId = String(++requestSequence)
    const headers: Record<string, string> = { ...Object.fromEntries(new Headers(init?.headers)), Cookie: cookie }
    if (stripBusinessMarker && new URL(String(url)).pathname !== PATHS.identity) delete headers['x-dsh-doubao-credential-lease']
    return new Promise<Response>((resolve, reject) => {
      pending.set(requestId, { url: String(url), init: { ...init, headers }, resolve, reject })
      sockets.at(-1)!.emit({ method: 'Fetch.requestPaused', params: { requestId, request: { url: String(url), method: init?.method ?? 'GET', headers } } })
    })
  }
  const context = createContext({ window: { location: new URL(pageUrl) }, URL, fetch: networkFetch, AbortController, TextDecoder, TextEncoder, setTimeout, clearTimeout })
  class Socket extends EventTarget {
    closed = false
    constructor(_url: string) {
      super()
      sockets.push(this)
      queueMicrotask(() => this.dispatchEvent(new Event('open')))
    }
    close() { this.closed = true; this.dispatchEvent(new Event('close')) }
    emit(data: unknown) { this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(data) })) }
    send(raw: string) {
      const request = JSON.parse(raw)
      const reply = (result: unknown) => this.emit({ id: request.id, result })
      if (request.method === 'Fetch.enable') { interception = true; queueMicrotask(() => reply({})) }
      else if (request.method === 'Fetch.disable') { interception = false; queueMicrotask(() => reply({})) }
      else if (request.method === 'Fetch.continueRequest' || request.method === 'Fetch.failRequest') {
        const paused = pending.get(request.params.requestId)
        pending.delete(request.params.requestId)
        if (paused) {
          if (request.method === 'Fetch.failRequest') paused.reject(new Error('request blocked'))
          else {
            const headers = request.params.headers ? Object.fromEntries(request.params.headers.map((header: { name: string; value: string }) => [header.name, header.value])) : Object.fromEntries(new Headers(paused.init?.headers))
            wireRequests.push({ url: paused.url, headers })
            void Promise.resolve(pageFetch(paused.url, { ...paused.init, headers })).then(paused.resolve, paused.reject)
          }
        }
        queueMicrotask(() => reply({}))
      } else if (request.method === 'Runtime.addBinding') {
        context.window[request.params.name] = (payload: string) => this.emit({ method: 'Runtime.bindingCalled', params: { name: request.params.name, payload } })
        queueMicrotask(() => reply({}))
      } else if (request.method === 'Runtime.evaluate') {
        const value = runInContext(request.params.expression, context)
        if (request.params.awaitPromise) void Promise.resolve(value).then(value => reply({ result: { value } }))
        else queueMicrotask(() => reply({ result: { value } }))
      } else queueMicrotask(() => reply({}))
    }
  }
  vi.stubGlobal('WebSocket', Socket)
  vi.stubGlobal('fetch', async () => {
    discoveries++
    return Response.json([{ type: 'page', url: targetUrl, webSocketDebuggerUrl: 'ws://fixture/actual-dispatch-page' }])
  })
  return { sockets, context, wireRequests, networkFetch, setCookie: (value: string) => { cookie = value }, stripBusinessMarker: () => { stripBusinessMarker = true }, disconnectBeforeBusiness: () => { disconnectBeforeBusiness = true }, discoveries: () => discoveries }
}

async function request(kind: 'json' | 'stream', signal?: AbortSignal, selectedUserId = expectedUserId, url = businessUrl): Promise<unknown> {
  if (kind === 'json') return liveBridge.json(url, '{}', 9222, signal, 'json', selectedUserId)
  const chunks: string[] = []
  for await (const chunk of liveBridge.stream(url, '{}', 9222, signal, undefined, selectedUserId)) chunks.push(chunk)
  return chunks.join('')
}

test.each(['json', 'stream'] as const)('%s checks the actual dispatch page and sends once on the same connection', async kind => {
  const paths: string[] = []
  const f = fixture(async (url, init) => {
    const target = new URL(String(url))
    paths.push(target.pathname)
    assert.equal(init?.redirect, 'error')
    assert.match(new Headers(init?.headers).get('cookie') ?? '', /sessionid=offline-lease-account/)
    assert.equal(new Headers(init?.headers).get('x-dsh-doubao-credential-lease'), null, 'the private marker must be removed before network dispatch')
    if (target.pathname === PATHS.identity) {
      assert.equal(init?.method, 'GET')
      assert.equal(target.searchParams.get('aid'), 'fixture-app')
      return Response.json(identity())
    }
    assert.equal(init?.method, 'POST')
    return new Response('business-result')
  })
  const result = await request(kind)
  assert.deepEqual(result, kind === 'json' ? { status: 200, text: 'business-result' } : 'business-result')
  assert.deepEqual(paths, [PATHS.identity, PATHS.quota])
  assert.equal(f.discoveries(), 1, 'verification must not reconnect or select a different target')
  assert.equal(f.sockets.length, 1)
  assert.equal(f.sockets[0].closed, true)
})

test.each(['json', 'stream'] as const)('%s accepts the chrome internal page and an identity without a display name', async kind => {
  let business = 0
  fixture(async url => {
    if (new URL(String(url)).pathname === PATHS.identity) return Response.json({ data: { user_id_str: expectedUserId } })
    business++
    return new Response('business-result')
  }, 'chrome://doubao-chat/chat?source=work')
  const result = await request(kind)
  assert.deepEqual(result, kind === 'json' ? { status: 200, text: 'business-result' } : 'business-result')
  assert.equal(business, 1)
})

test.each([
  'doubaowork://doubaowork-chat/chat',
  'chrome://doubaowork-chat/chat?source=work',
])('%s is a supported Doubao Work page for identity-checked dispatch', async pageUrl => {
  const paths: string[] = []
  const f = fixture(async url => {
    const path = new URL(String(url)).pathname
    paths.push(path)
    return path === PATHS.identity ? Response.json(identity()) : new Response('business-result')
  }, pageUrl, pageUrl)
  assert.deepEqual(await request('json'), { status: 200, text: 'business-result' })
  assert.deepEqual(paths, [PATHS.identity, PATHS.quota])
  assert.equal(f.discoveries(), 1)
})

test('target selection accepts only exact Doubao Work page origins without a port', () => {
  for (const url of ['doubaowork://doubaowork-chat/chat', 'chrome://doubaowork-chat/chat']) {
    assert.ok(pickTarget([{ type: 'page', url, webSocketDebuggerUrl: 'ws://fixture/work' }]), url)
  }

  const rejected = [
    'doubao://doubaowork-chat/chat',
    'https://doubaowork-chat/chat',
    'chrome://doubao-work-chat/chat',
    'chrome://doubaowork-chat.attacker.invalid/chat',
    'doubaowork://doubaowork-chat.attacker.invalid/chat',
    'chrome://doubaowork-chat:9444/chat',
    'doubaowork://doubaowork-chat:9444/chat',
    'chrome://user@doubaowork-chat/chat',
  ]
  for (const url of rejected) {
    assert.equal(pickTarget([{ type: 'page', url, webSocketDebuggerUrl: 'ws://fixture/work' }]), undefined, url)
  }
  assert.equal(pickTarget([{ type: 'service_worker', url: 'chrome://doubaowork-chat/' }]), undefined)
})

test.each(['json', 'stream'] as const)('%s refuses a Doubao Work page that navigates to an unsupported lookalike host', async kind => {
  let business = 0
  const pageUrl = 'chrome://doubaowork-chat/chat'
  const f = fixture(async url => {
    if (new URL(String(url)).pathname === PATHS.identity) {
      f.context.window.location = new URL('chrome://doubaowork-chat.attacker.invalid/chat')
      return Response.json(identity())
    }
    business++
    return new Response('must not be sent')
  }, pageUrl, pageUrl)

  await assert.rejects(request(kind), { code: 'BRIDGE_IDENTITY_UNCONFIRMED' })
  assert.equal(business, 0)
})

test.each([
  { label: 'missing', fields: {} },
  { label: 'empty', fields: { name: '' } },
  { label: 'blank', fields: { name: ' \t ' } },
])('the client checks identity, quota and chat through the chrome page with a $label display name', async ({ fields }) => {
  const business: string[] = []
  const f = fixture(async url => {
    const path = new URL(String(url)).pathname
    if (path === PATHS.identity) return Response.json({ code: 0, data: { user_id_str: expectedUserId, ...fields } })
    business.push(path)
    if (path === PATHS.quota) return Response.json({ code: 0, data: { window_limit_section: { window_limit_groups: [{ window_limits: [{ window_type: 4, total_amount: '100', used_amount: '3' }] }] } } })
    assert.equal(path, PATHS.chat)
    return new Response('event: STREAM_CHUNK\ndata: {"block_type":10000,"block_id":"answer","content":{"text_block":{"text":"OK"}}}\n\nevent: SSE_REPLY_END\ndata: {"end_type":3}\n\n')
  }, 'chrome://doubao-chat/chat?source=work')
  let direct = 0
  const client = new DoubaoClient({
    session: { cookie: 'sessionid=offline-fixture', userAgent: 'Offline fixture', query: { aid: 'fixture-app', device_id: 'fixture-device' }, capturedAt: '2026-12-07' },
    identity: { userId: expectedUserId }, bridge: true, bridgeTransport: liveBridge,
    fetch: async () => { direct++; throw new Error('unsigned account request must not be sent') },
  })
  const model: ModelConfig = { id: 'fixture-model', modelItemKey: 'fixture-model', name: 'Offline', mode: 'work', source: 'manual', enabled: true, contextWindow: 128000, maxTokens: 8192, images: false, reasoning: false, tools: false, thinking: 'disabled' }
  assert.equal((await client.getIdentity()).userId, expectedUserId)
  assert.equal((await client.getQuota()).available, 97)
  const events: WorkStreamEvent[] = []
  for await (const event of client.streamWorkChat('offline', { model, requestMode: 'chat' })) events.push(event)
  assert.equal(events.map(event => event.text ?? '').join(''), 'OK')
  assert.equal(events.at(-1)?.done, true)
  assert.deepEqual(business, [PATHS.quota, PATHS.chat])
  assert.equal(direct, 0)
  assert.ok(f.sockets.every(socket => socket.closed))
})

test.each(['json', 'stream'] as const)('%s rejects a chrome lookalike page before the business fetch', async kind => {
  let business = 0
  fixture(async url => {
    if (new URL(String(url)).pathname === PATHS.identity) return Response.json(identity())
    business++
    return new Response('must not be sent')
  }, 'chrome://doubao-chat.attacker.invalid/chat')
  await assert.rejects(request(kind), { code: 'BRIDGE_IDENTITY_UNCONFIRMED' })
  assert.equal(business, 0)
})

const invalidIdentities = [
  { label: 'different account on the selected target', response: () => Response.json(identity('private-other-account')), code: 'BRIDGE_ACCOUNT_MISMATCH' },
  { label: 'not logged in', response: () => Response.json(identity(), { status: 401 }) },
  { label: 'top-level refusal', response: () => Response.json(identity(expectedUserId, { code: 710022004 })) },
  { label: 'alternate top-level refusal', response: () => Response.json(identity(expectedUserId, { status_code: 710022004 })) },
  { label: 'nested refusal', response: () => Response.json({ data: { user_id_str: expectedUserId, name: '页面账号', error_code: 42 } }) },
  { label: 'nested status refusal', response: () => Response.json({ data: { user_id_str: expectedUserId, name: '页面账号', status_code: 42 } }) },
  { label: 'invalid business code', response: () => Response.json(identity(expectedUserId, { code: null })) },
  { label: 'missing identity', response: () => Response.json({ code: 0 }) },
  { label: 'invalid JSON', response: () => new Response('private-identity-body') },
  { label: 'unsafe numeric identity', response: () => Response.json(identity(Number.MAX_SAFE_INTEGER + 1)) },
  { label: 'invalid identity characters', response: () => Response.json(identity('private\naccount')) },
  { label: 'empty identity', response: () => Response.json(identity('')) },
  { label: 'redirected identity', response: () => { const response = Response.json(identity()); Object.defineProperty(response, 'redirected', { value: true }); return response } },
  { label: 'identity transport failure', response: () => { throw new Error('private network diagnostics') } },
]

test.each(invalidIdentities.flatMap(value => (['json', 'stream'] as const).map(kind => ({ ...value, kind }))))(
  '$kind refuses $label before the business fetch', async ({ kind, response, code }) => {
    let business = 0
    const f = fixture(async url => {
      if (new URL(String(url)).pathname === PATHS.identity) return response()
      business++
      return new Response('must not be sent')
    })
    await assert.rejects(request(kind), error => {
      assert.ok(error instanceof BridgeIdentityError)
      assert.equal(error.code, code ?? 'BRIDGE_IDENTITY_UNCONFIRMED')
      assert.doesNotMatch(error.message, /private|710022004|42|https:/)
      return true
    })
    assert.equal(business, 0)
    assert.equal(f.sockets.length, 1)
    assert.equal(f.sockets[0].closed, true)
  },
)

test('a verified identity GET reuses its actual-page verification response', async () => {
  let requests = 0
  fixture(async (_url, init) => {
    requests++
    assert.equal(init?.method, 'GET')
    return Response.json(identity())
  })
  const result = await bridgeJson({ url: `https://www.doubao.com${PATHS.identity}`, expectedUserId })
  assert.deepEqual(JSON.parse(result.text), identity())
  assert.equal(requests, 1)
})

const identityRefusals = [
  { label: 'HTTP 429', status: 429, payload: { code: 710022004, decision: { type: 'verify' } } },
  { label: 'HTTP 403', status: 403, payload: { code: 710022004, decision: { type: 'verify' } } },
  { label: 'HTTP 429 without JSON', status: 429, payload: undefined },
  { label: 'top-level code', status: 200, payload: { code: 710022004, decision: { type: 'verify' } } },
  { label: 'top-level error_code', status: 200, payload: { error_code: 710022004, decision: { type: 'verify' } } },
  { label: 'top-level status_code', status: 200, payload: { status_code: 710022004, decision: { type: 'verify' } } },
  { label: 'nested error_code', status: 200, payload: { data: { error_code: 710022004, decision: { type: 'verify' } } } },
  { label: 'nested status_code', status: 200, payload: { data: { status_code: '710022004', decision: { type: 'verify' } } } },
]

test.each(identityRefusals)('the identity GET preserves its $label refusal for account-wide classification', async ({ status, payload }) => {
  const text = payload ? JSON.stringify(payload) : 'private upstream rate-limit page'
  let requests = 0
  const f = fixture(async (url, init) => {
    requests++
    assert.equal(new URL(String(url)).pathname, PATHS.identity)
    assert.equal(init?.method, 'GET')
    assert.equal(init?.redirect, 'error')
    return new Response(text, { status })
  })
  assert.deepEqual(await bridgeJson({ url: `https://www.doubao.com${PATHS.identity}`, expectedUserId }), { status, text })
  assert.equal(requests, 1, 'a rejected identity preflight must never dispatch another request')
  assert.equal(f.sockets[0].closed, true)
})

test.each(identityRefusals.flatMap(value => (['json', 'stream'] as const).map(kind => ({ ...value, kind }))))(
  'a $kind business guard stops on an identity $label refusal without returning it as the business result', async ({ kind, status, payload }) => {
    let identities = 0, business = 0
    const f = fixture(async url => {
      if (new URL(String(url)).pathname === PATHS.identity) {
        identities++
        return new Response(payload ? JSON.stringify(payload) : 'private upstream rate-limit page', { status })
      }
      business++
      return new Response('must not dispatch')
    })
    await assert.rejects(request(kind), error => error instanceof BridgeIdentityError && error.code === 'BRIDGE_IDENTITY_UNCONFIRMED')
    assert.equal(identities, 1)
    assert.equal(business, 0)
    assert.equal(f.sockets[0].closed, true)
  },
)

test.each(invalidIdentities.filter(value => [
  'different account on the selected target', 'invalid business code', 'missing identity', 'invalid JSON',
  'unsafe numeric identity', 'invalid identity characters', 'empty identity', 'redirected identity', 'identity transport failure',
].includes(value.label)))('the identity GET still rejects $label instead of treating it as an upstream refusal', async ({ response, code }) => {
  fixture(async () => response())
  await assert.rejects(bridgeJson({ url: `https://www.doubao.com${PATHS.identity}`, expectedUserId }), error =>
    error instanceof BridgeIdentityError && error.code === (code ?? 'BRIDGE_IDENTITY_UNCONFIRMED'))
})

test('an identity POST cannot enable refusal preservation for its internal identity check', async () => {
  const methods: Array<string | undefined> = []
  fixture(async (_url, init) => {
    methods.push(init?.method)
    return Response.json({ code: 710022004 }, { status: 429 })
  })
  await assert.rejects(bridgeJson({ url: `https://www.doubao.com${PATHS.identity}`, body: '{}', expectedUserId }), { code: 'BRIDGE_IDENTITY_UNCONFIRMED' })
  assert.deepEqual(methods, ['GET'])
})

test('the identity GET does not preserve a refusal after the selected page navigates', async () => {
  const f = fixture(async () => {
    f.context.window.location = new URL('https://www.doubao.com/login')
    return Response.json({ code: 710022004 }, { status: 429 })
  })
  await assert.rejects(bridgeJson({ url: `https://www.doubao.com${PATHS.identity}`, expectedUserId }), { code: 'BRIDGE_IDENTITY_UNCONFIRMED' })
})

test('cancelling an identity GET discards its late refusal response', async () => {
  let started!: () => void, release!: () => void
  const entered = new Promise<void>(resolve => { started = resolve })
  const paused = new Promise<void>(resolve => { release = resolve })
  let pageSignal: AbortSignal | undefined
  const f = fixture(async (_url, init) => {
    pageSignal = init?.signal ?? undefined
    started()
    await paused
    return Response.json({ code: 710022004 }, { status: 429 })
  })
  const controller = new AbortController()
  const pending = bridgeJson({ url: `https://www.doubao.com${PATHS.identity}`, expectedUserId, signal: controller.signal })
  const rejected = assert.rejects(pending, { name: 'AbortError' })
  await entered
  controller.abort()
  release()
  await rejected
  assert.equal(pageSignal?.aborted, true)
  assert.equal(f.sockets[0].closed, true)
})

test.each(['json', 'stream'] as const)('%s refuses a target that navigated to a nonofficial page without any fetch', async kind => {
  let requests = 0
  fixture(async () => { requests++; return Response.json(identity()) }, 'https://private.invalid/chat')
  await assert.rejects(request(kind), { code: 'BRIDGE_IDENTITY_UNCONFIRMED' })
  assert.equal(requests, 0)
})

test.each(['json', 'stream'] as const)('%s refuses invalid expected identities before any page fetch', async kind => {
  let requests = 0
  fixture(async () => { requests++; return Response.json(identity()) })
  await assert.rejects(request(kind, undefined, ''), { code: 'BRIDGE_IDENTITY_UNCONFIRMED' })
  assert.equal(requests, 0)
})

test.each(['json', 'stream'] as const)('%s refuses a page that navigated while its identity response was pending', async kind => {
  let business = 0
  const f = fixture(async url => {
    if (new URL(String(url)).pathname === PATHS.identity) {
      f.context.window.location = new URL('https://www.doubao.com/login')
      return Response.json(identity())
    }
    business++
    return new Response('must not be sent')
  })
  await assert.rejects(request(kind), { code: 'BRIDGE_IDENTITY_UNCONFIRMED' })
  assert.equal(business, 0)
})

test.each(['json', 'stream'] as const)('%s refuses a nonofficial business URL before any page fetch', async kind => {
  let requests = 0
  fixture(async () => { requests++; return Response.json(identity()) })
  await assert.rejects(request(kind, undefined, expectedUserId, 'https://private.invalid/request'), { code: 'BRIDGE_IDENTITY_UNCONFIRMED' })
  assert.equal(requests, 0)
})

test.each(['json', 'stream'] as const)('%s cancellation during same-page verification never sends business requests', async kind => {
  let started!: () => void, release!: () => void
  const entered = new Promise<void>(resolve => { started = resolve })
  const paused = new Promise<void>(resolve => { release = resolve })
  let business = 0
  let pageSignal: AbortSignal | undefined
  const f = fixture(async (url, init) => {
    if (new URL(String(url)).pathname === PATHS.identity) {
      pageSignal = init?.signal ?? undefined
      started()
      await paused
      return Response.json(identity())
    }
    business++
    return new Response('must not be sent')
  })
  const controller = new AbortController()
  const pending = request(kind, controller.signal)
  const rejected = assert.rejects(pending, { name: 'AbortError' })
  await entered
  controller.abort()
  release()
  await rejected
  await new Promise<void>(resolve => setImmediate(resolve))
  assert.equal(pageSignal?.aborted, true)
  assert.equal(business, 0)
  assert.equal(f.sockets[0].closed, true)
})

test('safe numeric identities keep their exact decimal identity', async () => {
  fixture(async url => new URL(String(url)).pathname === PATHS.identity ? Response.json(identity(1234)) : Response.json({ code: 0 }))
  assert.equal((await bridgeJson({ url: businessUrl, expectedUserId: '1234' })).status, 200)
})

test('stream identity failures preserve their typed fixed diagnostics through the bridge API', async () => {
  fixture(async () => Response.json(identity('private-other-account')))
  await assert.rejects(async () => {
    for await (const _chunk of bridgeStream({ url: businessUrl, body: '{}', expectedUserId })) { /* Drain. */ }
  }, error => error instanceof BridgeIdentityError && error.code === 'BRIDGE_ACCOUNT_MISMATCH')
})

test.each(['json', 'stream'] as const)('%s blocks a cookie-jar account switch after the verified identity response', async kind => {
  let business = 0
  const f = fixture(async url => {
    if (new URL(String(url)).pathname === PATHS.identity) {
      const response = Response.json(identity())
      // The response still describes A; another official-client task changes
      // the global HttpOnly session before the page dispatches its next fetch.
      f.setCookie('sessionid=offline-other-account; sid_tt=offline-other-account; uid_tt=offline-other-user')
      return response
    }
    business++
    return new Response('must not dispatch under B')
  })
  await assert.rejects(request(kind), { code: 'BRIDGE_ACCOUNT_MISMATCH' })
  assert.equal(business, 0)
  assert.equal(f.wireRequests.length, 1)
  assert.equal(f.sockets[0].closed, true)
})

test.each(['json', 'stream'] as const)('%s dispatches with the exact verified cookie snapshot and strips its private marker', async kind => {
  const original = 'sessionid=offline-stable-account; sid_tt=offline-stable-account; msToken=before-identity'
  let businessCookie = ''
  const f = fixture(async (url, init) => {
    assert.equal(new Headers(init?.headers).get('x-dsh-doubao-credential-lease'), null)
    if (new URL(String(url)).pathname === PATHS.identity) {
      // A non-login cookie may rotate. It must not replace the full snapshot
      // whose ownership the identity response actually proved.
      f.setCookie('sessionid=offline-stable-account; sid_tt=offline-stable-account; msToken=after-identity')
      return Response.json(identity())
    }
    businessCookie = new Headers(init?.headers).get('cookie') ?? ''
    return new Response('same account')
  })
  f.setCookie(original)
  await request(kind)
  assert.equal(businessCookie, original)
})

test.each(['json', 'stream'] as const)('%s permits a same-account sid_guard refresh and pins the verified credentials', async kind => {
  const original = 'sessionid=offline-stable-account; sid_tt=offline-stable-account; sid_guard=offline-session%7Cbefore-expiry'
  const f = fixture(async url => {
    if (new URL(String(url)).pathname === PATHS.identity) {
      f.setCookie('sessionid=offline-stable-account; sid_tt=offline-stable-account; sid_guard=offline-session%7Cafter-expiry')
      return Response.json(identity())
    }
    return new Response('same account')
  })
  f.setCookie(original)

  const result = await request(kind)
  assert.deepEqual(result, kind === 'json' ? { status: 200, text: 'same account' } : 'same account')
  assert.equal(f.wireRequests.length, 2)
  assert.ok(f.wireRequests.every(request => request.headers.Cookie === original), 'both requests keep the complete server-verified snapshot')
})

test.each((['json', 'stream'] as const).flatMap(kind => ['sessionid', 'sid_tt'].map(changed => ({ kind, changed }))))(
  '$kind still blocks a changed $changed when sid_guard refreshes', async ({ kind, changed }) => {
    let business = 0
    const f = fixture(async url => {
      if (new URL(String(url)).pathname === PATHS.identity) {
        f.setCookie(`sessionid=${changed === 'sessionid' ? 'offline-other-account' : 'offline-stable-account'}; sid_tt=${changed === 'sid_tt' ? 'offline-other-account' : 'offline-stable-account'}; sid_guard=offline-session%7Cafter-expiry`)
        return Response.json(identity())
      }
      business++
      return new Response('must not dispatch')
    })
    f.setCookie('sessionid=offline-stable-account; sid_tt=offline-stable-account; sid_guard=offline-session%7Cbefore-expiry')

    await assert.rejects(request(kind), { code: 'BRIDGE_ACCOUNT_MISMATCH' })
    assert.equal(business, 0)
    assert.equal(f.wireRequests.length, 1)
  },
)

test.each(['json', 'stream'] as const)('%s refuses sid_guard without a stable login credential', async kind => {
  let requests = 0
  const f = fixture(async () => { requests++; return Response.json(identity()) })
  f.setCookie('sid_guard=offline-session%7Cexpiry; uid_tt=offline-user')

  await assert.rejects(request(kind), { code: 'BRIDGE_IDENTITY_UNCONFIRMED' })
  assert.equal(requests, 0)
})

test.each(['json', 'stream'] as const)('%s refuses missing or unreadable authentication cookies before dispatch', async kind => {
  let requests = 0
  const f = fixture(async () => { requests++; return Response.json(identity()) })
  f.setCookie('msToken=not-a-login')
  await assert.rejects(request(kind), { code: 'BRIDGE_IDENTITY_UNCONFIRMED' })
  assert.equal(requests, 0)
})

test('credential interception leaves an official-page request to an unrelated path unchanged', async () => {
  const unrelatedHeaders: Array<Record<string, string>> = []
  const f = fixture(async (url, init) => {
    if (new URL(String(url)).pathname === PATHS.identity) {
      await f.networkFetch('https://www.doubao.com/alice/other-official-request', { method: 'POST', headers: { 'x-official-request': 'untouched' }, body: '{"official":true}' })
      return Response.json(identity())
    }
    if (new Headers(init?.headers).has('x-official-request')) unrelatedHeaders.push(Object.fromEntries(new Headers(init?.headers)))
    return new Response('ok')
  })
  await request('json')
  assert.deepEqual(unrelatedHeaders, [{ cookie: 'sessionid=offline-lease-account; sid_tt=offline-lease-account; uid_tt=offline-lease-user', 'x-official-request': 'untouched' }])
})

test.each(['json', 'stream'] as const)('%s fails closed when a preload preserves identity headers but discards only the business marker', async kind => {
  let businesses = 0
  const f = fixture(async url => {
    if (new URL(String(url)).pathname === PATHS.identity) return Response.json(identity())
    businesses++
    return new Response('must not dispatch')
  })
  f.stripBusinessMarker()
  await assert.rejects(request(kind), { code: 'BRIDGE_IDENTITY_UNCONFIRMED' })
  assert.equal(businesses, 0)
  assert.equal(f.wireRequests.length, 1)
  assert.equal(f.sockets[0].closed, true)
})

test('a stream disconnect before business interception retains its transport failure', async () => {
  let businesses = 0
  const f = fixture(async url => {
    if (new URL(String(url)).pathname === PATHS.identity) return Response.json(identity())
    businesses++
    return new Response('must not dispatch')
  })
  f.disconnectBeforeBusiness()
  await assert.rejects(request('stream'), error => {
    assert.ok(error instanceof Error)
    assert.ok(!(error instanceof BridgeIdentityError))
    assert.equal(error.message, 'client page closed')
    return true
  })
  assert.equal(businesses, 0)
  assert.equal(f.wireRequests.length, 1)
  assert.equal(f.sockets[0].closed, true)
})

test('a stream disconnect while continuing verified credentials retains its transport failure', async () => {
  let businesses = 0
  const f = fixture(async url => {
    if (new URL(String(url)).pathname === PATHS.identity) return Response.json(identity())
    businesses++
    // Dispatch may already have reached the server before CDP acknowledges
    // Fetch.continueRequest. A lost command response proves no credential refusal.
    f.sockets[0].close()
    throw new Error('private transport disconnected after dispatch')
  })
  await assert.rejects(request('stream'), error => {
    assert.ok(error instanceof Error)
    assert.ok(!(error instanceof BridgeIdentityError))
    assert.equal(error.message, 'client page closed')
    return true
  })
  assert.equal(businesses, 1)
  assert.equal(f.wireRequests.length, 2)
  assert.equal(f.sockets[0].closed, true)
})
