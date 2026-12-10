/** VM/CDP regression fixtures for the official internal page's missing Cookie.
 * Both jar snapshots and request-carried credentials must be fixed at dispatch;
 * a previously verified user ID never substitutes for a credential binding.
 * These fixtures do not exercise the official client's native signing SDK.
 */
import assert from 'node:assert/strict'
import { createContext, runInContext } from 'node:vm'
import { afterEach, test, vi } from 'vitest'
import { BridgeIdentityError, bridgeJson, bridgeStream, lastCredentialBinding, resetCredentialBinding } from '../src/doubao/bridge.js'
import { PATHS } from '../src/doubao/protocol.js'

afterEach(() => { vi.unstubAllGlobals(); resetCredentialBinding() })

const expectedUserId = 'binding-selected-account'
const businessUrl = `https://www.doubao.com${PATHS.quota}?aid=binding-app`
const identityResponse = (userId: string): Response => Response.json({ code: 0, data: { user_id_str: userId, name: '页面账号' } })

interface HarnessOptions {
  /** Page URL the guarded program runs in. */
  pageUrl?: string
  /** Which requests arrive without a Cookie header, the way the client page's do. */
  omitRequestCookie?: boolean | ((path: string) => boolean)
  /** Cookie pairs `Network.getCookies` answers with, per call. */
  storeCookies?: (call: number) => unknown
  /** Runs the page's own fetch and resolves each dispatched request. */
  pageFetch: (url: string, init: RequestInit | undefined, headers: Record<string, string>) => Promise<Response>
}

/** A CDP socket that executes the real guarded JSON and stream page programs. */
function harness(options: HarnessOptions) {
  const pageUrl = options.pageUrl ?? 'chrome://doubao-chat/chat?source=work'
  const sockets: Socket[] = []
  const wire: Array<{ url: string; headers: Record<string, string> }> = []
  const storeUrls: unknown[] = []
  const pending = new Map<string, { url: string; init?: RequestInit; resolve: (response: Response) => void; reject: (error: Error) => void }>()
  let sequence = 0
  let interception = false

  const networkFetch: typeof fetch = async (url, init) => {
    if (!interception) return options.pageFetch(String(url), init, {})
    const requestId = String(++sequence)
    const path = new URL(String(url)).pathname
    const headers: Record<string, string> = { ...Object.fromEntries(new Headers(init?.headers)) }
    const omit = typeof options.omitRequestCookie === 'function'
      ? options.omitRequestCookie(path)
      : options.omitRequestCookie === true
    if (!omit) headers.Cookie = 'sessionid=binding-page-account; sid_tt=binding-page-account'
    return new Promise<Response>((resolve, reject) => {
      pending.set(requestId, { url: String(url), init: { ...init, headers }, resolve, reject })
      sockets.at(-1)!.emit({ method: 'Fetch.requestPaused', params: { requestId, request: { url: String(url), method: init?.method ?? 'GET', headers } } })
    })
  }

  const context = createContext({
    window: { location: new URL(pageUrl) } as Record<string, unknown>,
    URL, fetch: networkFetch, AbortController, TextDecoder, TextEncoder, setTimeout, clearTimeout,
  })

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
      const request = JSON.parse(raw) as { id: number; method: string; params: Record<string, unknown> }
      const reply = (result: unknown): void => this.emit({ id: request.id, result })
      if (request.method === 'Fetch.enable') { interception = true; queueMicrotask(() => reply({})) }
      else if (request.method === 'Fetch.disable') { interception = false; queueMicrotask(() => reply({})) }
      else if (request.method === 'Network.getCookies') {
        const call = ++storeCalls
        storeUrls.push(request.params.urls)
        try {
          const cookies = options.storeCookies ? options.storeCookies(call) : []
          queueMicrotask(() => reply({ cookies }))
        } catch {
          queueMicrotask(() => this.emit({ id: request.id, error: { message: 'private CDP failure' } }))
        }
      } else if (request.method === 'Fetch.continueRequest' || request.method === 'Fetch.failRequest') {
        const paused = pending.get(String(request.params.requestId))
        pending.delete(String(request.params.requestId))
        if (paused) {
          if (request.method === 'Fetch.failRequest') paused.reject(new Error('request blocked'))
          else {
            const sent = Array.isArray(request.params.headers)
              ? Object.fromEntries((request.params.headers as Array<{ name: string; value: string }>).map(header => [header.name, header.value]))
              : paused.init?.headers as Record<string, string>
            wire.push({ url: paused.url, headers: sent })
            void Promise.resolve(options.pageFetch(paused.url, paused.init, sent)).then(paused.resolve, paused.reject)
          }
        }
        queueMicrotask(() => reply({}))
      } else if (request.method === 'Runtime.addBinding') {
        context.window[String(request.params.name)] = (payload: string) => this.emit({ method: 'Runtime.bindingCalled', params: { name: request.params.name, payload } })
        queueMicrotask(() => reply({}))
      } else if (request.method === 'Runtime.evaluate') {
        const value = runInContext(String(request.params.expression), context)
        if (request.params.awaitPromise) void Promise.resolve(value).then(text => reply({ result: { value: text } }))
        else queueMicrotask(() => reply({ result: { value } }))
      } else queueMicrotask(() => reply({}))
    }
  }

  let storeCalls = 0
  vi.stubGlobal('WebSocket', Socket)
  vi.stubGlobal('fetch', async () => Response.json([
    { type: 'page', url: pageUrl, webSocketDebuggerUrl: 'ws://fixture/binding-page' },
  ]))
  return { wire, storeUrls, storeReads: () => storeCalls }
}

/** Answer identity then business, recording what the server actually saw. */
function responder(seen: string[], business = 'business-result') {
  return async (url: string): Promise<Response> => {
    const path = new URL(url).pathname
    seen.push(path)
    return path === PATHS.identity ? identityResponse(expectedUserId) : new Response(business)
  }
}

async function dispatch(kind: 'json' | 'stream', signal?: AbortSignal, onDispatch?: () => void): Promise<unknown> {
  const options = { url: businessUrl, body: '{}', port: 9222, expectedUserId, signal, onDispatch }
  if (kind === 'json') return bridgeJson(options)
  const chunks: string[] = []
  for await (const chunk of bridgeStream(options)) chunks.push(chunk)
  return chunks.join('')
}

const transports = ['json', 'stream'] as const

test.each([
  { label: 'Doubao Work custom scheme JSON GET', pageUrl: 'doubaowork://doubaowork-chat/chat', kind: 'json-get' },
  { label: 'Doubao Work custom scheme JSON POST', pageUrl: 'doubaowork://doubaowork-chat/chat', kind: 'json-post' },
  { label: 'Doubao Work custom scheme stream POST', pageUrl: 'doubaowork://doubaowork-chat/chat', kind: 'stream' },
  { label: 'Doubao Work chrome scheme JSON GET', pageUrl: 'chrome://doubaowork-chat/chat', kind: 'json-get' },
  { label: 'Doubao Work chrome scheme JSON POST', pageUrl: 'chrome://doubaowork-chat/chat', kind: 'json-post' },
  { label: 'Doubao Work chrome scheme stream POST', pageUrl: 'chrome://doubaowork-chat/chat', kind: 'stream' },
] as const)('$label sends credentials on both cross-origin fetches', async ({ pageUrl, kind }) => {
  const paths: string[] = []
  const h = harness({
    pageUrl,
    omitRequestCookie: true,
    storeCookies: () => [{ name: 'sessionid', value: 'jar-account' }],
    pageFetch: async (url, init) => {
      paths.push(new URL(url).pathname)
      assert.equal(init?.credentials, 'include', 'cross-origin work pages must send their page-owned credentials')
      return new URL(url).pathname === PATHS.identity ? identityResponse(expectedUserId) : new Response('business-result')
    },
  })

  let result: unknown
  if (kind === 'json-get') result = await bridgeJson({ url: businessUrl, port: 9222, expectedUserId })
  else result = await dispatch(kind === 'stream' ? 'stream' : 'json')
  assert.deepEqual(result, kind === 'stream' ? 'business-result' : { status: 200, text: 'business-result' })
  assert.deepEqual(paths, [PATHS.identity, PATHS.quota])
  assert.equal(h.storeReads(), 2)
  assert.equal(h.wire.length, 2)
  for (const request of h.wire) assert.equal(request.headers.Cookie, 'sessionid=jar-account')
})

test.each(transports)('%s pins a special-origin page jar snapshot to identity and business requests', async kind => {
  const seen: string[] = []
  const h = harness({
    omitRequestCookie: true,
    storeCookies: () => [{ name: 'sessionid', value: 'jar-account' }, { name: 'sid_tt', value: 'jar-account' }, { name: 'opaque', value: 'full-snapshot' }],
    pageFetch: responder(seen),
  })

  const result = await dispatch(kind)
  assert.deepEqual(result, kind === 'json' ? { status: 200, text: 'business-result' } : 'business-result')
  assert.deepEqual(seen, [PATHS.identity, PATHS.quota])
  assert.equal(h.storeReads(), 2, 'one URL-scoped jar read per guarded request')
  assert.deepEqual(h.storeUrls.map(value => new URL((value as string[])[0]).pathname), [PATHS.identity, PATHS.quota])
  assert.equal(lastCredentialBinding(), 'store')

  for (const entry of h.wire) {
    assert.equal(entry.headers.Cookie, 'sessionid=jar-account; sid_tt=jar-account; opaque=full-snapshot')
    assert.equal(entry.headers['x-dsh-doubao-credential-lease'], undefined, 'the private marker is always removed')
  }
  assert.equal(h.wire.at(-1)?.headers['content-type'], 'application/json', 'the rest of the headers must survive')
})

const invalidStores = [
  { label: 'empty jar', cookies: [] },
  { label: 'non-login jar', cookies: [{ name: 'uid_tt', value: 'user-id-is-not-a-login' }] },
  { label: 'empty login', cookies: [{ name: 'sessionid', value: '' }] },
  { label: 'whitespace login', cookies: [{ name: 'sessionid', value: ' ' }] },
  { label: 'malformed response', cookies: {} },
  { label: 'missing cookie list', cookies: undefined },
  { label: 'malformed entry', cookies: [null] },
  { label: 'non-string value', cookies: [{ name: 'sessionid', value: 42 }] },
  { label: 'cookie injection', cookies: [{ name: 'sessionid', value: 'a; sessionid=b' }] },
  { label: 'header injection', cookies: [{ name: 'sessionid', value: 'a\r\nCookie: b' }] },
  { label: 'invalid name', cookies: [{ name: 'bad name', value: 'a' }, { name: 'sessionid', value: 'a' }] },
  { label: 'ambiguous login scopes', cookies: [{ name: 'sessionid', value: 'a', path: '/' }, { name: 'sessionid', value: 'b', path: '/passport' }] },
  { label: 'oversized snapshot', cookies: [{ name: 'sessionid', value: 'a'.repeat(131_073) }] },
  { label: 'CDP query failure', cookies: new Error('private cookie query failure') },
]

test.each(invalidStores.flatMap(value => transports.map(kind => ({ ...value, kind }))))(
  '$kind refuses $label before any request is released', async ({ kind, cookies }) => {
    const seen: string[] = []
    harness({ omitRequestCookie: true, storeCookies: () => { if (cookies instanceof Error) throw cookies; return cookies }, pageFetch: responder(seen) })
    await assert.rejects(dispatch(kind), { code: 'BRIDGE_IDENTITY_UNCONFIRMED' })
    assert.deepEqual(seen, [], 'a prior user ID must never substitute for bound credentials')
    assert.equal(lastCredentialBinding(), 'unbound')
  },
)

test.each(transports.flatMap(kind => ['empty', 'malformed', 'cdp-failure'].map(failure => ({ kind, failure }))))('$kind blocks a $failure jar after identity without dispatching the switched account', async ({ kind, failure }) => {
  let actualAccount = expectedUserId
  const businessAccounts: string[] = []
  const h = harness({
    omitRequestCookie: true,
    storeCookies: call => {
      if (call === 1) return [{ name: 'sessionid', value: actualAccount }]
      if (failure === 'cdp-failure') throw new Error('private CDP failure')
      return failure === 'empty' ? [] : [{ name: 'sessionid', value: 42 }]
    },
    pageFetch: async url => {
      if (new URL(url).pathname === PATHS.identity) {
        const response = identityResponse(actualAccount)
        actualAccount = 'different-account'
        return response
      }
      businessAccounts.push(actualAccount)
      return new Response('must not be sent')
    },
  })
  await assert.rejects(dispatch(kind), { code: 'BRIDGE_IDENTITY_UNCONFIRMED' })
  assert.deepEqual(businessAccounts, [])
  assert.equal(h.wire.length, 1)
  assert.equal(lastCredentialBinding(), 'unbound')
})

test.each(transports)('%s pins the verified account when the jar switches after the business observation', async kind => {
  let actualAccount = expectedUserId
  const accounts: string[] = []
  harness({
    omitRequestCookie: true,
    storeCookies: call => {
      const snapshot = [{ name: 'sessionid', value: actualAccount }]
      if (call === 2) actualAccount = 'different-account'
      return snapshot
    },
    pageFetch: async (url, _init, headers) => {
      // Emulate the server choosing the explicit request Cookie, and falling
      // back to the official hook's current jar only when no header is pinned.
      const account = headers.Cookie?.match(/sessionid=([^;]+)/)?.[1] ?? actualAccount
      accounts.push(account)
      return new URL(url).pathname === PATHS.identity ? identityResponse(account) : new Response('business-result')
    },
  })
  await dispatch(kind)
  assert.equal(actualAccount, 'different-account', 'switch happens before the actual wire release')
  assert.deepEqual(accounts, [expectedUserId, expectedUserId])
})

test.each(transports)('%s fixes the identity request credentials before accepting its response', async kind => {
  let actualAccount = expectedUserId
  const accounts: string[] = []
  harness({
    omitRequestCookie: true,
    storeCookies: call => {
      const snapshot = [{ name: 'sessionid', value: actualAccount }]
      if (call === 1) actualAccount = 'different-account'
      return snapshot
    },
    pageFetch: async (url, _init, headers) => {
      const account = headers.Cookie?.match(/sessionid=([^;]+)/)?.[1] ?? actualAccount
      accounts.push(account)
      return new URL(url).pathname === PATHS.identity ? identityResponse(account) : new Response('must not be sent')
    },
  })
  await assert.rejects(dispatch(kind), { code: 'BRIDGE_ACCOUNT_MISMATCH' })
  assert.deepEqual(accounts, [expectedUserId], 'identity uses A, then business is blocked on the B jar')
})

test('replacing the jar between the two requests is still an account mismatch', async () => {
  const seen: string[] = []
  harness({
    omitRequestCookie: true,
    storeCookies: (call) => [{ name: 'sessionid', value: call === 1 ? 'jar-account' : 'other-account' }],
    pageFetch: responder(seen),
  })
  await assert.rejects(
    bridgeJson({ url: businessUrl, body: '{}', port: 9222, protocol: 'json', expectedUserId }),
    (error: unknown) => error instanceof BridgeIdentityError && error.code === 'BRIDGE_ACCOUNT_MISMATCH',
  )
  assert.deepEqual(seen, [PATHS.identity], 'the business request must not be released')
})

test('an https page that sends no cookie is refused rather than excused', async () => {
  const seen: string[] = []
  harness({
    pageUrl: 'https://www.doubao.com/chat/',
    omitRequestCookie: true,
    storeCookies: () => [{ name: 'sessionid', value: 'jar-account' }],
    pageFetch: responder(seen),
  })
  await assert.rejects(
    bridgeJson({ url: businessUrl, body: '{}', port: 9222, protocol: 'json', expectedUserId }),
    (error: unknown) => error instanceof BridgeIdentityError && error.code === 'BRIDGE_IDENTITY_UNCONFIRMED',
  )
  assert.deepEqual(seen, [], 'nothing may be dispatched')
})

test('a business request that loses the cookie after a verified one is refused', async () => {
  const seen: string[] = []
  harness({
    // Identity carries a real cookie; the business leg loses it.
    omitRequestCookie: path => path !== PATHS.identity,
    storeCookies: () => [],
    pageFetch: responder(seen),
  })
  await assert.rejects(
    bridgeJson({ url: businessUrl, body: '{}', port: 9222, protocol: 'json', expectedUserId }),
    (error: unknown) => error instanceof BridgeIdentityError && error.code === 'BRIDGE_IDENTITY_UNCONFIRMED',
  )
  assert.deepEqual(seen, [PATHS.identity], 'the business request must not be released')
})

test('the normal request-carried path is unchanged', async () => {
  const seen: string[] = []
  const h = harness({ storeCookies: () => [], pageFetch: responder(seen) })
  const result = await bridgeJson({ url: businessUrl, body: '{}', port: 9222, protocol: 'json', expectedUserId })
  assert.deepEqual(result, { status: 200, text: 'business-result' })
  assert.equal(h.storeReads(), 0, 'a request with a cookie never needs the jar')
  assert.equal(lastCredentialBinding(), 'request')
  // The verified cookie is pinned onto the dispatch, as 0.7.0 already did.
  assert.equal(h.wire.at(-1)?.headers.Cookie, 'sessionid=binding-page-account; sid_tt=binding-page-account')
})

test.each(transports)('%s does not dispatch after cancellation during the business jar observation', async kind => {
  const controller = new AbortController(), onDispatch = vi.fn()
  const seen: string[] = []
  harness({
    omitRequestCookie: true,
    storeCookies: call => {
      if (call === 2) controller.abort()
      return [{ name: 'sessionid', value: 'jar-account' }]
    },
    pageFetch: responder(seen),
  })
  await assert.rejects(dispatch(kind, controller.signal, onDispatch), { name: 'AbortError' })
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(seen, [PATHS.identity])
  assert.equal(onDispatch.mock.calls.length, 0)
})

test('a request Cookie cannot silently become a store observation mid-operation', async () => {
  const seen: string[] = []
  harness({
    omitRequestCookie: path => path !== PATHS.identity,
    storeCookies: () => [{ name: 'sessionid', value: 'binding-page-account' }, { name: 'sid_tt', value: 'binding-page-account' }],
    pageFetch: responder(seen),
  })
  await assert.rejects(dispatch('json'), { code: 'BRIDGE_IDENTITY_UNCONFIRMED' })
  assert.deepEqual(seen, [PATHS.identity])
})
