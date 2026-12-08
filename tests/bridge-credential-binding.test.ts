/**
 * Credential binding when the page cannot send a Cookie header.
 *
 * Issue #18's follow-up reported the regression precisely: 0.7.0 added
 * `guardPageCredentials`, which required every guarded request to carry a login
 * cookie, and the client's `chrome://doubao-chat` surface structurally cannot —
 * a special-origin renderer has no document.cookie for an https origin, and the
 * network stack refuses to attach cookies for a special-scheme initiator.
 *
 * Verified on a real Chromium before this fix: a `chrome://` page's fetch carries
 * no Cookie header at all, while `Network.getCookies` from that same CDP session
 * still returns the origin's HttpOnly cookies. So the fingerprint does not have
 * to come from a header that will never exist.
 *
 * What must stay true while relaxing that:
 *   - an https page that sends no cookie still stops the dispatch (stripping a
 *     credential is not the same as being unable to send one);
 *   - credentials that change between the identity request and the business
 *     request are still an account mismatch;
 *   - the plugin never invents a Cookie header for a request that had none.
 */
import assert from 'node:assert/strict'
import { createContext, runInContext } from 'node:vm'
import { afterEach, test, vi } from 'vitest'
import { BridgeIdentityError, bridgeJson, lastCredentialBinding, resetCredentialBinding } from '../src/doubao/bridge.js'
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
  storeCookies?: (call: number) => Array<{ name: string; value: string }>
  /** Runs the page's own fetch and resolves each dispatched request. */
  pageFetch: (url: string, init: RequestInit | undefined, headers: Record<string, string>) => Promise<Response>
}

/** A CDP socket that speaks just enough for the guarded JSON path. */
function harness(options: HarnessOptions) {
  const pageUrl = options.pageUrl ?? 'chrome://doubao-chat/chat?source=work'
  const sockets: Socket[] = []
  const wire: Array<{ url: string; headers: Record<string, string> }> = []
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
    window: { location: new URL(pageUrl) },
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
        const cookies = options.storeCookies?.(call) ?? []
        queueMicrotask(() => reply({ cookies }))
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
  return { wire, storeReads: () => storeCalls }
}

/** Answer identity then business, recording what the server actually saw. */
function responder(seen: string[], business = 'business-result') {
  return async (url: string): Promise<Response> => {
    const path = new URL(url).pathname
    seen.push(path)
    return path === PATHS.identity ? identityResponse(expectedUserId) : new Response(business)
  }
}

test('a special-origin page with no Cookie header binds through the browser jar', async () => {
  const seen: string[] = []
  const h = harness({
    omitRequestCookie: true,
    storeCookies: () => [{ name: 'sessionid', value: 'jar-account' }, { name: 'sid_tt', value: 'jar-account' }],
    pageFetch: responder(seen),
  })

  const result = await bridgeJson({ url: businessUrl, body: '{}', port: 9222, protocol: 'json', expectedUserId })
  assert.deepEqual(result, { status: 200, text: 'business-result' })
  assert.deepEqual(seen, [PATHS.identity, PATHS.quota])
  assert.equal(h.storeReads(), 2, 'one jar read per guarded request')
  assert.equal(lastCredentialBinding(), 'store')

  // The jar fingerprint is what bound the two requests — the plugin must not
  // invent the header it never saw.
  for (const entry of h.wire) {
    assert.equal(entry.headers.Cookie, undefined, 'a request without a cookie must stay without one')
    assert.equal(entry.headers['x-dsh-doubao-credential-lease'], undefined, 'the private marker is always removed')
  }
  assert.equal(h.wire.at(-1)?.headers['content-type'], 'application/json', 'the rest of the headers must survive')
})

test('a jar holding no identity cookie falls back to the server-verified user id', async () => {
  const seen: string[] = []
  harness({ omitRequestCookie: true, storeCookies: () => [], pageFetch: responder(seen) })
  const result = await bridgeJson({ url: businessUrl, body: '{}', port: 9222, protocol: 'json', expectedUserId })
  assert.deepEqual(result, { status: 200, text: 'business-result' })
  assert.equal(lastCredentialBinding(), 'unbound')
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
