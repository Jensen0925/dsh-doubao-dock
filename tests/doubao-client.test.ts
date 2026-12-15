import { test, vi } from 'vitest'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { CheckinRequestError, DOUBAO_PROMPT_MAX_BYTES, DoubaoClient, DoubaoError, WorkRequestError, WorkRiskDiagnosticError, formatWorkRequestError, formatWorkRiskDiagnostics, type WorkStreamEvent } from '../src/doubao/client.js'
import { DAILY_CHECKIN_GROUP, PATHS, record } from '../src/doubao/protocol.js'
import type { DoubaoSessionSecret, ModelConfig } from '../src/types.js'
import type { BridgeTransport } from '../src/doubao/bridge.js'
import { richMediaImageBlock } from './fixtures/image-output.js'
const session: DoubaoSessionSecret = { cookie: 'sessionid=private-session; msToken=private-ms-token', userAgent: 'Own Browser/1', referer: 'https://www.doubao.com/chat/', secChUa: '"Chromium";v="147"', query: { aid: 'own-aid', device_id: 'own-device', fp: 'own-fp' }, capturedAt: '2026-11-28' }
const model: ModelConfig = { id: 'seed-lite-7b', modelItemKey: 'seed-lite-7b', name: 'Lite', mode: 'work', source: 'fallback', enabled: true, contextWindow: 128000, maxTokens: 8192, images: false, reasoning: true, tools: true, thinking: 'enabled' }
const frame = (event: string, data: unknown): string => `id: 1\nevent: ${event}\ndata: ${JSON.stringify(data)}\n\n`
const textBlock = (text: string, id = 'answer', parent = '', type = 10000): unknown => ({ block_type: type, block_id: id, parent_id: parent, content: { text_block: { text } } })
const end = frame('SSE_REPLY_END', { end_type: 3 })
const collect = async (stream: AsyncIterable<WorkStreamEvent>): Promise<WorkStreamEvent[]> => { const out: WorkStreamEvent[] = []; for await (const event of stream) out.push(event); return out }
const finishedAck = (): Response => Response.json({ code: 0, data: { msgs: [{ body: { agent_finished: {} } }] } })
const path = (url: string | URL | Request): string => new URL(String(url)).pathname
const checkinDetail = (checkedInToday: boolean, extra: Record<string, unknown> = {}): unknown => ({ code: 0, data: { campaign_code: DAILY_CHECKIN_GROUP, tasks: [{ campaign_code: 'daily_signin', campaign_group_code: DAILY_CHECKIN_GROUP, daily_checkin: { checked_in_today: checkedInToday, ...extra } }] } })
const checkinSession: DoubaoSessionSecret = { ...session, query: { ...session.query, runtime_version: 'own-runtime' } }
const pendingUntilAbort = (signal: AbortSignal | null | undefined, onAbort: () => void = () => {}): Promise<Response> => new Promise((_resolve, reject) => {
  const abort = (): void => { onAbort(); reject(signal?.reason ?? new DOMException('aborted', 'AbortError')) }
  if (signal?.aborted) abort(); else signal?.addEventListener('abort', abort, { once: true })
})

test('identity lookups preserve string user IDs and normalize safe numeric account IDs', async () => {
  for (const field of ['user_id_str', 'user_id', 'uid']) {
    for (const id of ['12345678901234567890', '000123', 'user-'.repeat(30), 0, 123, Number.MAX_SAFE_INTEGER]) {
      const client = new DoubaoClient({ session, requestForTests: async () => Response.json({ code: 0, data: { name: '测试账号', [field]: id } }) })
      assert.deepEqual(await client.getIdentity(), { nickname: '测试账号', userId: String(id) })
    }
  }
})

test('identity lookups never use fractional or unsafe numbers as stable user IDs', async () => {
  for (const field of ['user_id_str', 'user_id', 'uid']) {
    for (const id of [-1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
      const client = new DoubaoClient({ session, requestForTests: async () => Response.json({ code: 0, data: { name: '测试账号', [field]: id } }) })
      assert.deepEqual(await client.getIdentity(), { nickname: '测试账号' })
    }
  }
})

test('check-in discovers the account daily task, claims its confirmed scene and verifies today again', async () => {
  const seen: Array<{ path: string; body: unknown }> = []
  let reads = 0
  const client = new DoubaoClient({ session: checkinSession, requestForTests: async (url, init) => {
    const endpoint = new URL(String(url))
    assert.equal(endpoint.origin, 'https://www.doubao.com')
    assert.equal(endpoint.searchParams.get('runtime_version'), 'own-runtime')
    assert.equal(endpoint.searchParams.get('device_id'), 'own-device')
    assert.equal(new Headers(init?.headers).get('cookie'), session.cookie)
    assert.equal(init?.method, 'POST')
    seen.push({ path: endpoint.pathname, body: JSON.parse(String(init?.body)) })
    return Response.json(endpoint.pathname === PATHS.campaign ? checkinDetail(reads++ > 0) : { code: 0, data: { checked_in: true, idempotent: false, reward_status: 3, reward_amount: 200, secret: 'must-not-return' } })
  } })
  assert.deepEqual(await client.checkin(), { status: 'success', reward: 200 })
  assert.deepEqual(seen, [
    { path: PATHS.campaign, body: { campaign_group_code: DAILY_CHECKIN_GROUP } },
    { path: PATHS.checkin, body: { scene: DAILY_CHECKIN_GROUP } },
    { path: PATHS.campaign, body: { campaign_group_code: DAILY_CHECKIN_GROUP } },
  ])
})

test('check-in accepts its endpoints business success codes 0 and 200 without loosening task confirmation', async () => {
  for (const code of [200, '200', 0, '0']) {
    let reads = 0
    const client = new DoubaoClient({ session: checkinSession, requestForTests: async url => {
      if (path(url) === PATHS.campaign) return Response.json({ ...record(checkinDetail(reads++ > 0)), code })
      return Response.json({ code, data: { checked_in: true, reward_status: 3, reward_amount: 200 } })
    } })
    assert.deepEqual(await client.checkin(), { status: 'success', reward: 200 })
    assert.equal(reads, 2)
  }
  const unconfirmed = new DoubaoClient({ session: checkinSession, requestForTests: async () => Response.json({ code: 200, data: {} }) })
  await assert.rejects(unconfirmed.checkin(), (error: unknown) => error instanceof CheckinRequestError && error.code === 'INVALID_RESPONSE' && error.phase === 'activity')
  const nonCampaign = new DoubaoClient({ session, requestForTests: async () => Response.json({ code: 200, data: { user_id_str: '1' } }) })
  await assert.rejects(nonCampaign.getIdentity(), (error: unknown) => error instanceof DoubaoError && error.code === 'UPSTREAM_ERROR' && error.upstreamCode === 200)
})

test('check-in failures retain only fixed request phases and HTTP status for safe diagnostics', async () => {
  for (const phase of ['activity', 'claim', 'verification'] as const) {
    let reads = 0
    const client = new DoubaoClient({ session: checkinSession, requestForTests: async url => {
      const current = path(url) === PATHS.checkin ? 'claim' : reads++ === 0 ? 'activity' : 'verification'
      if (current === phase) return new Response('private-session private-ms-token must not be returned', { status: 404 })
      return Response.json(current === 'claim' ? { code: 0, data: { checked_in: true } } : checkinDetail(false))
    } })
    await assert.rejects(client.checkin(), (error: unknown) => error instanceof CheckinRequestError && error.phase === phase && error.httpStatus === 404 && !error.message.includes('private-session'))
  }
  const invalidJson = new DoubaoClient({ session: checkinSession, requestForTests: async () => new Response('<html>private-session</html>') })
  await assert.rejects(invalidJson.checkin(), (error: unknown) => error instanceof CheckinRequestError && error.phase === 'activity' && error.httpStatus === 200 && error.code === 'INVALID_RESPONSE' && !error.message.includes('private-session'))
  const rejected = new DoubaoClient({ session: checkinSession, requestForTests: async () => Response.json({ code: 710010202, msg: 'private-session user-specific upstream text' }) })
  await assert.rejects(rejected.checkin(), (error: unknown) => error instanceof CheckinRequestError && error.httpStatus === 200 && error.upstreamCode === 710010202)
})

test('aborting a pending check-in detail prevents claims and verification, including late responses', async () => {
  for (const checkedInToday of [false, true]) {
    const controller = new AbortController(), seen: string[] = []
    let finish: ((response: Response) => void) | undefined
    let requestSignal: AbortSignal | null | undefined
    const client = new DoubaoClient({ session: checkinSession, requestForTests: async (url, init) => {
      seen.push(path(url)); requestSignal = init?.signal
      // Deliberately return a late reply even after cancellation to exercise the boundary.
      return new Promise<Response>(resolve => { finish = resolve })
    } })
    const pending = client.checkin(controller.signal)
    assert.ok(finish)
    assert.equal(requestSignal?.aborted, false)
    controller.abort()
    assert.equal(requestSignal?.aborted, true)
    finish(Response.json(checkinDetail(checkedInToday)))
    await assert.rejects(pending, { name: 'AbortError' })
    assert.deepEqual(seen, [PATHS.campaign])
  }
  let requests = 0
  const controller = new AbortController()
  controller.abort()
  const client = new DoubaoClient({ session: checkinSession, requestForTests: async () => { requests++; return Response.json(checkinDetail(false)) } })
  await assert.rejects(client.checkin(controller.signal), { name: 'AbortError' })
  assert.equal(requests, 0, 'an already-aborted operation must not access the network')
})

test('already checked-in and accounts without the task make no claim requests', async () => {
  for (const [payload, expected] of [
    [checkinDetail(true, { reward: { reward_amount: 200 } }), { status: 'already', reward: 200 }],
    [{ code: 0, data: { campaign_code: DAILY_CHECKIN_GROUP, tasks: [{ task_kind: 'chat_activity' }] } }, { status: 'unavailable', message: '豆包当前未向该账号提供每日签到活动。' }],
  ] as const) {
    const seen: string[] = []
    const client = new DoubaoClient({ session: checkinSession, requestForTests: async url => { seen.push(path(url)); return Response.json(payload) } })
    assert.deepEqual(await client.checkin(), expected)
    assert.deepEqual(seen, [PATHS.campaign])
  }
})

test('incomplete or reduced campaign reads never imply eligibility or no available check-in', async () => {
  let requests = 0
  const missing = new DoubaoClient({ session: { ...session, query: undefined }, requestForTests: async () => { requests++; return Response.json({}) } })
  await assert.rejects(missing.checkin(), (error: unknown) => error instanceof DoubaoError && error.code === 'IDENTITY_INCOMPLETE')
  assert.equal(requests, 0)
  for (const [payload, expectedCode] of [
    [{ code: 0, data: { campaign_code: DAILY_CHECKIN_GROUP, tasks: [] } }, 'IDENTITY_INCOMPLETE'],
    [{ code: 0, data: {} }, 'INVALID_RESPONSE'],
    [{ data: { campaign_code: DAILY_CHECKIN_GROUP, tasks: [] } }, 'INVALID_RESPONSE'],
    [{ code: 0, data: { campaign_code: DAILY_CHECKIN_GROUP, tasks: [{ campaign_code: 'daily_signin', daily_checkin: {} }] } }, 'INVALID_RESPONSE'],
  ] as const) {
    const seen: string[] = []
    const client = new DoubaoClient({ session, requestForTests: async url => { seen.push(path(url)); return Response.json(payload) } })
    await assert.rejects(client.checkin(), (error: unknown) => error instanceof DoubaoError && error.code === expectedCode)
    assert.deepEqual(seen, [PATHS.campaign])
  }
})

test('idempotent claims are already done and malformed, unrewarded or unconfirmed claims fail', async () => {
  for (const [data, confirmed, expected] of [
    [{ checked_in: true, idempotent: true, reward_amount: 200 }, true, 'already'],
    [{ checked_in: true }, true, 'success'],
    [{ checked_in: false }, true, 'error'],
    [{ idempotent: true }, true, 'error'],
    [{ checked_in: true, reward_status: 4, reward_amount: 200 }, true, 'error'],
    [{ checked_in: true, reward_status: 3 }, false, 'error'],
  ] as const) {
    let reads = 0
    const client = new DoubaoClient({ session: checkinSession, requestForTests: async url => Response.json(path(url) === PATHS.campaign ? checkinDetail(reads++ > 0 && confirmed) : { code: 0, data }) })
    if (expected === 'error') await assert.rejects(client.checkin(), (error: unknown) => error instanceof DoubaoError && error.code === 'CHECKIN_UNCONFIRMED')
    else assert.equal((await client.checkin()).status, expected)
  }
  const client = new DoubaoClient({ session: checkinSession, requestForTests: async () => Response.json(checkinDetail(true, { reward_status: 4 })) })
  await assert.rejects(client.checkin(), (error: unknown) => error instanceof DoubaoError && error.code === 'CHECKIN_REWARD_FAILED')
})

test('check-in authentication, risk challenges and transport errors preserve safe failure handling', async () => {
  for (const code of [710012001, 710022004]) {
    let requests = 0
    const client = new DoubaoClient({ session: checkinSession, requestForTests: async () => { requests++; return Response.json({ code, msg: 'private-session private-ms-token' }) } })
    await assert.rejects(client.checkin(), (error: unknown) => error instanceof DoubaoError && error.code === (code === 710012001 ? 'AUTH' : 'REQUEST_RESTRICTED') && !error.message.includes('private-session') && !error.message.includes('private-ms-token'))
    if (code === 710022004) {
      await assert.rejects(client.checkin(), (error: unknown) => error instanceof DoubaoError && error.code === 'REQUEST_RESTRICTED')
      assert.equal(requests, 1)
    }
  }
  const broken = new DoubaoClient({ session: checkinSession, requestForTests: async () => { throw new Error('network private-session private-ms-token') } })
  await assert.rejects(broken.checkin(), (error: unknown) => error instanceof DoubaoError && error.code === 'TRANSPORT' && !error.message.includes('private-session') && !error.message.includes('private-ms-token'))
})

test('cookie and captured identity go only to fixed official origin; redirects are refused', async () => {
  const seen: string[] = []
  const client = new DoubaoClient({ session, requestForTests: async (url, init) => {
    const endpoint = new URL(String(url)); seen.push(endpoint.origin)
    const headers = new Headers(init?.headers)
    assert.equal(endpoint.origin, 'https://www.doubao.com')
    assert.equal(endpoint.searchParams.get('device_id'), 'own-device')
    assert.equal(headers.get('user-agent'), 'Own Browser/1')
    assert.equal(headers.get('cookie'), session.cookie)
    assert.equal(init?.redirect, 'error')
    return Response.json({ code: 0, data: { user_id_str: '1', name: '测试账号', avatar_url: 'https://example.com/avatar.png', token: 'must-not-expose' } })
  } })
  assert.deepEqual(await client.getIdentity(), { userId: '1', nickname: '测试账号', avatarUrl: 'https://example.com/avatar.png' })
  assert.deepEqual(seen, ['https://www.doubao.com'])
  assert.throws(() => new DoubaoClient({ session: { ...session, referer: 'https://evil.test/' } }), /官方/)
  assert.throws(() => new DoubaoClient({ session: { ...session, cookie: 'sessionid=x\r\nx-inject:y' } }), /格式无效/)
})

test('work calls require the signed-in browser device identity before any network request', async () => {
  let count = 0
  const client = new DoubaoClient({ session: { ...session, query: undefined }, requestForTests: async () => { count++; return new Response('') } })
  await assert.rejects(collect(client.streamWorkChat('hi', { model })), (error: unknown) => error instanceof DoubaoError && error.code === 'IDENTITY_INCOMPLETE')
  assert.equal(count, 0)
})

test('work request does not reject prompts at the former fixed byte threshold', async () => {
  let chatRequests = 0
  const client = new DoubaoClient({ session, requestForTests: async url => {
    if (path(url) === PATHS.ack) return finishedAck()
    chatRequests++
    return new Response(frame('STREAM_CHUNK', textBlock('OK')) + end)
  } })
  const events = await collect(client.streamWorkChat('界'.repeat(74_000), { model }))
  assert.equal(chatRequests, 1)
  assert.deepEqual(events.at(-1), { done: true })
})

test('upstream request-size rejection reports prompt bytes and declared tool count', async () => {
  const client = new DoubaoClient({ session, requestForTests: async () => new Response('too large', { status: 413 }) })
  await assert.rejects(collect(client.streamWorkChat('中文', {
    model,
    declaredTools: [
      { type: 'function', function: { name: 'read_file' } },
      { type: 'function', function: { name: 'write_file' } },
    ],
  })), (error: unknown) => error instanceof WorkRequestError
    && error.code === 'CONTEXT_WINDOW_EXCEEDED'
    && error.status === 413
    && error.promptBytes === 6
    && error.toolCount === 2
    && error.message.includes('6 字节')
    && error.message.includes('2 个')
    && error.message.includes('/compact'))
})

test.each(['a', '中', '😀'])('invalid-parameter rejection uses the exact UTF-8 boundary for %s without changing the prompt', async character => {
  for (const bytes of [DOUBAO_PROMPT_MAX_BYTES, DOUBAO_PROMPT_MAX_BYTES + 1]) {
    const unitBytes = Buffer.byteLength(character, 'utf8')
    const prompt = character.repeat(Math.floor(bytes / unitBytes)) + 'a'.repeat(bytes % unitBytes)
    let requests = 0
    const client = new DoubaoClient({ session, requestForTests: async (url, init) => {
      if (path(url).endsWith('/ack')) return finishedAck()
      requests++
      const body = JSON.parse(String(init?.body))
      assert.equal(body.messages[0].content_block[0].content.text_block.text, prompt)
      return new Response(frame('STREAM_ERROR', { error_code: 710020202, error_msg: 'common invalid param; private-session PRIVATE_REQUEST_DETAIL' }))
    } })
    await assert.rejects(collect(client.streamWorkChat(prompt, { model, declaredTools: [{ type: 'function', function: { name: 'read_file' } }] })), (error: unknown) => {
      assert.ok(error instanceof WorkRequestError)
      assert.equal(error.code, bytes > DOUBAO_PROMPT_MAX_BYTES ? 'CONTEXT_WINDOW_EXCEEDED' : 'INVALID_REQUEST')
      assert.equal(error.status, bytes > DOUBAO_PROMPT_MAX_BYTES ? 413 : 400)
      assert.equal(error.upstreamCode, 710020202)
      assert.equal(error.promptBytes, bytes)
      assert.equal(error.toolCount, 1)
      assert.match(error.message, new RegExp(`${bytes} 字节`))
      assert.match(error.message, /710020202|\/compact/)
      assert.doesNotMatch(error.message, /common invalid param|private-session|PRIVATE_REQUEST_DETAIL/)
      return true
    })
    assert.equal(requests, 1, 'request classification must not resend or reject the prompt before the upstream response')
  }
})

test('small invalid-parameter failures keep actionable diagnostics without claiming a size overflow', async () => {
  const client = new DoubaoClient({ session, requestForTests: async url => path(url).endsWith('/ack') ? finishedAck()
    : new Response(frame('STREAM_ERROR', { error_code: 710020202, error_msg: 'common invalid param; PRIVATE_UPSTREAM_DETAIL' })) })
  await assert.rejects(collect(client.streamWorkChat('短会话', { model })), (error: unknown) => {
    assert.ok(error instanceof WorkRequestError)
    assert.equal(error.code, 'INVALID_REQUEST')
    assert.equal(error.promptBytes, 9)
    assert.match(error.message, /9 字节，声明工具 0 个/)
    assert.match(error.message, /短会话仍失败/)
    assert.doesNotMatch(error.message, /过大|超过|PRIVATE_UPSTREAM_DETAIL/)
    return true
  })
})

test.each([
  [710012001, 'AUTH'], [710022004, 'REQUEST_RESTRICTED'], [710010702, 'TASK_RUNTIME_UNAVAILABLE'], [999999, 'UPSTREAM_ERROR'],
] as const)('oversized prompts preserve unrelated failure %i as %s', async (code, expected) => {
  const client = new DoubaoClient({ session, requestForTests: async url => path(url).endsWith('/ack') ? finishedAck()
    : new Response(frame('STREAM_ERROR', { error_code: code, error_msg: 'unrelated failure' })) })
  await assert.rejects(collect(client.streamWorkChat('a'.repeat(DOUBAO_PROMPT_MAX_BYTES + 1), { model })), (error: unknown) => {
    assert.ok(error instanceof DoubaoError)
    assert.equal(error.code, expected)
    assert.equal(error.upstreamCode, code)
    assert.equal(error instanceof WorkRequestError, false)
    return true
  })
})

test.each([
  ['豆包内容审核拒绝：涉嫌违反豆包使用规范', 'CONTENT_REFUSED'],
  ['当前账号积分不足', 'QUOTA_EXHAUSTED'],
  ['account rate limit exceeded', 'ACCOUNT_RATE_LIMITED'],
])('explicit rejection "%s" keeps priority over an oversized invalid-parameter envelope', async (message, expected) => {
  const client = new DoubaoClient({ session, requestForTests: async url => path(url).endsWith('/ack') ? finishedAck()
    : new Response(frame('STREAM_ERROR', { error_code: 710020202, error_msg: message })) })
  await assert.rejects(collect(client.streamWorkChat('a'.repeat(DOUBAO_PROMPT_MAX_BYTES + 1), { model })), (error: unknown) => {
    assert.ok(error instanceof DoubaoError)
    assert.equal(error.code, expected)
    assert.equal(error instanceof WorkRequestError, false)
    return true
  })
})

test('work-request public formatting ignores mutable messages and rejects invalid diagnostic numbers', () => {
  const error = new WorkRequestError(new DoubaoError('PRIVATE_UPSTREAM_DETAIL', 'UPSTREAM_ERROR', 502, 710020202), { promptBytes: 9, toolCount: 2 })
  const safe = formatWorkRequestError(error)
  error.message = 'PRIVATE_MUTATED_DETAIL'
  assert.equal(formatWorkRequestError(error), safe)
  assert.doesNotMatch(safe, /PRIVATE_/)
  const invalid = new WorkRequestError(new DoubaoError('PRIVATE_UPSTREAM_DETAIL', 'UPSTREAM_ERROR', 502, 710020202), { promptBytes: Number.NaN, toolCount: -1 })
  assert.equal(invalid.promptBytes, 0)
  assert.equal(invalid.toolCount, 0)
  assert.match(formatWorkRequestError(invalid), /提示词 0 字节，声明工具 0 个/)
  assert.doesNotMatch(formatWorkRequestError(invalid), /NaN|-1|PRIVATE_/)
})

test('initial notify text, incremental answer, public reasoning and final split frame are all preserved', async () => {
  const chunks = [
    frame('FULL_MSG_NOTIFY', { content: { content_block: [textBlock('DO NOT ECHO THE USER')] } }),
    frame('STREAM_MSG_NOTIFY', { content: { content_block: [textBlock('你')] } }),
    frame('STREAM_CHUNK', textBlock('', 'thinking', '', 10040)),
    frame('STREAM_CHUNK', textBlock('摘要', 'thinking-child', 'thinking')),
    frame('STREAM_CHUNK', textBlock('好')),
    end.slice(0, -3), end.slice(-3),
  ]
  const raw = new TextEncoder().encode(chunks.join(''))
  const client = new DoubaoClient({ session, requestForTests: async url => path(url) === '/alice/office/tool_local/msg/ack' ? finishedAck() : new Response(new ReadableStream({
    start(controller) { for (let index = 0; index < raw.length; index += 2) controller.enqueue(raw.slice(index, index + 2)); controller.close() },
  })) })
  const events = await collect(client.streamWorkChat('hi', { model }))
  assert.equal(events.map(event => event.text ?? '').join(''), '你好')
  assert.equal(events.map(event => event.reasoning ?? '').join(''), '摘要')
  assert.deepEqual(events.at(-1), { done: true })
})

test('issue 9 reconstructed raw SSE replay exercises title-echo suppression through the stream parser', async () => {
  const raw = readFileSync(new URL('./fixtures/thinking-title-echo-issue9-reconstructed.sse', import.meta.url), 'utf8')
  const client = new DoubaoClient({ session, requestForTests: async url => {
    assert.equal(path(url), PATHS.chat)
    return new Response(raw, { headers: { 'content-type': 'text/event-stream' } })
  } })
  const events = await collect(client.streamWorkChat('hi', { model, requestMode: 'chat' }))
  assert.equal(events.map(event => event.text ?? '').join(''), 'OK')
  assert.equal(events.map(event => event.reasoning ?? '').join(''), '明确回复要求\n\n')
  assert.deepEqual(events.at(-1), { done: true })
})

test.each(['STREAM_CHUNK', 'CHUNK_DELTA'] as const)('%s preserves overlapping and repeated deltas without inferring a first replay', async eventName => {
  // Synthetic delta cases, not evidence of an upstream snapshot/replay protocol.
  const cases = [
    { notify: ['哈'], chunks: [textBlock('哈哈')], expected: '哈哈哈' },
    { notify: ['1'], chunks: [textBlock('10')], expected: '110' },
    { notify: ['哈'], chunks: [textBlock('哈'), textBlock('哈')], expected: '哈哈哈' },
    { notify: [], chunks: [textBlock('哈'), textBlock('哈哈')], expected: '哈哈哈' },
    { notify: [''], chunks: [textBlock('1'), textBlock('10')], expected: '110' },
    { notify: ['哈'], chunks: [textBlock(''), textBlock('哈哈')], expected: '哈哈哈' },
    { notify: ['哈'], chunks: [textBlock('摘要', 'thinking', '', 10040), textBlock('哈哈')], expected: '哈哈哈', reasoning: '摘要' },
    { notify: ['哈'], chunks: [textBlock('哈哈', 'another-answer')], expected: '哈哈哈' },
    { notify: ['哈', '哈'], chunks: [textBlock('哈哈')], expected: '哈哈哈哈' },
    { notify: ['答案'], chunks: [textBlock('答案'), textBlock('续')], expected: '答案答案续' },
    { notify: ['答'], chunks: [textBlock('答案'), textBlock('答案续')], expected: '答答案答案续' },
  ]
  for (const requestMode of ['chat', 'task'] as const) for (const sample of cases) {
    const raw = sample.notify.map(text => frame('STREAM_MSG_NOTIFY', { content: { content_block: [textBlock(text)] } })).join('')
      + sample.chunks.map(chunk => frame(eventName, chunk)).join('') + end
    const client = new DoubaoClient({ session, requestForTests: async url => path(url) === PATHS.chat ? new Response(raw) : finishedAck() })
    const events = await collect(client.streamWorkChat('hi', { model, requestMode }))
    assert.equal(events.map(event => event.text ?? '').join(''), sample.expected, `${requestMode}: ${JSON.stringify(sample)}`)
    assert.equal(events.map(event => event.reasoning ?? '').join(''), sample.reasoning ?? '')
    assert.deepEqual(events.at(-1), { done: true })
  }
})

test.each(['STREAM_CHUNK', 'CHUNK_DELTA'] as const)('%s does not infer cumulative semantics from the summary field', async eventName => {
  const summary = (text: string) => ({ block_type: 10040, block_id: 'thinking', content: { text_block: { summary: text } } })
  for (const requestMode of ['chat', 'task'] as const) for (const [first, second] of [['哈', '哈哈'], ['1', '10'], ['哈', '哈']]) {
    const raw = frame('STREAM_MSG_NOTIFY', { content: { content_block: [summary(first)] } })
      + frame(eventName, summary(second)) + frame(eventName, textBlock('答案')) + end
    const client = new DoubaoClient({ session, requestForTests: async url => path(url) === PATHS.chat ? new Response(raw) : finishedAck() })
    const events = await collect(client.streamWorkChat('hi', { model, requestMode }))
    assert.equal(events.map(event => event.reasoning ?? '').join(''), first + second)
    assert.equal(events.map(event => event.text ?? '').join(''), '答案')
    assert.deepEqual(events.at(-1), { done: true })
  }
})

test('socket close without SSE_REPLY_END is never a successful work response', async () => {
  const client = new DoubaoClient({ session, requestForTests: async url => path(url).endsWith('/ack') ? finishedAck() : new Response(frame('STREAM_CHUNK', textBlock('half'))) })
  await assert.rejects(collect(client.streamWorkChat('hi', { model })), (error: unknown) => error instanceof DoubaoError && error.code === 'STREAM_CLOSED')
})

test.each(['request', 'body'] as const)('SSE terminal drains a stalled idle ACK %s within the bounded jitter window and cleans the task directory', async stalled => {
  vi.useFakeTimers()
  try {
    let ackAborted = false, runtimeRoot = ''
    const client = new DoubaoClient({ session, requestForTests: async (url, init) => {
      if (path(url) === PATHS.chat) {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>
        runtimeRoot = String(record(record(record(body.option)?.general_task_param)?.client_option)?.workspace)
        return new Response(frame('STREAM_CHUNK', textBlock('finished answer')) + end)
      }
      if (stalled === 'request') return pendingUntilAbort(init?.signal, () => { ackAborted = true })
      return new Response(new ReadableStream<Uint8Array>({ start(controller) {
        init?.signal?.addEventListener('abort', () => { ackAborted = true; controller.error(new DOMException('aborted', 'AbortError')) }, { once: true })
      } }))
    } })
    const stream = client.streamWorkChat('hi', { model })
    assert.equal((await stream.next()).value?.text, 'finished answer')
    const rest = collect(stream)
    await vi.advanceTimersByTimeAsync(4499)
    assert.equal(ackAborted, false)
    await vi.advanceTimersByTimeAsync(1)
    assert.deepEqual(await rest, [{ done: true }])
    assert.equal(ackAborted, true)
    assert.equal(existsSync(runtimeRoot), false)
  } finally { vi.useRealTimers() }
})

test.each([PATHS.upload, PATHS.complete])('SSE terminal never cancels an active native %s handshake at the idle deadline', async waitAt => {
  vi.useFakeTimers()
  try {
    let started: () => void = () => {}, release: (response: Response) => void = () => {}
    const waiting = new Promise<void>(resolve => { started = resolve })
    let commandSignal: AbortSignal | null | undefined
    const requests: string[] = []
    const client = new DoubaoClient({ session, requestForTests: async (url, init) => {
      const endpoint = path(url)
      requests.push(endpoint)
      if (endpoint === PATHS.chat) return new Response(frame('STREAM_CHUNK', textBlock('transfer')) + end)
      if (endpoint === PATHS.ack) return Response.json({ code: 0, data: { msgs: [{ body: { cmd_call: { id: 'work_apply', input: JSON.stringify({ operations: [{ type: 'write_file', path: 'not-written.txt', content: 'x' }] }) } } }] } })
      if (endpoint === waitAt) {
        commandSignal = init?.signal
        started()
        return new Promise<Response>(resolve => { release = resolve })
      }
      return Response.json({ code: 0 })
    } })
    const stream = client.streamWorkChat('write', { model, declaredTools: [{ type: 'function', function: { name: 'write_file' } }] })
    assert.equal((await stream.next()).value?.text, 'transfer')
    let settled = false
    const rest = collect(stream).then(events => { settled = true; return events })
    await waiting
    await vi.advanceTimersByTimeAsync(1000)
    assert.equal(commandSignal?.aborted, false)
    assert.equal(settled, false)
    release(Response.json({ code: 0 }))
    const events = await rest
    assert.equal(events.length, 1)
    assert.equal(events[0].handoff, true)
    assert.equal(events[0].toolCalls?.[0].name, 'write_file')
    assert.equal(requests.filter(endpoint => endpoint === PATHS.upload).length, 1)
    assert.equal(requests.filter(endpoint => endpoint === PATHS.complete).length, 1)
  } finally { vi.useRealTimers() }
})

test.each(['before-terminal', 'after-terminal'] as const)('a slow metadata handshake accepted %s leaves time to receive the following native command', async accepted => {
  vi.useFakeTimers()
  try {
    let started: () => void = () => {}, release: (response: Response) => void = () => {}
    const waiting = new Promise<void>(resolve => { started = resolve })
    let emitEnd: () => void = () => {}, commandSignal: AbortSignal | null | undefined
    let ackCount = 0, uploadCount = 0, completeCount = 0
    const client = new DoubaoClient({ session, requestForTests: async (url, init) => {
      const endpoint = path(url)
      if (endpoint === PATHS.chat) return new Response(new ReadableStream<Uint8Array>({ start(controller) {
        controller.enqueue(new TextEncoder().encode(frame('STREAM_CHUNK', textBlock('transfer')) + (accepted === 'after-terminal' ? end : '')))
        emitEnd = () => { controller.enqueue(new TextEncoder().encode(end)) }
      } }))
      if (endpoint === PATHS.ack) {
        const command = ackCount++ === 0
          ? { id: 'init_agent_workspace', input: JSON.stringify({ operations: [{ type: 'ensure_dir', path: '.sessions' }] }) }
          : { id: 'work_apply', input: JSON.stringify({ operations: [{ type: 'write_file', path: 'not-written.txt', content: 'x' }] }) }
        return Response.json({ code: 0, data: { msgs: [{ body: { cmd_call: command } }] } })
      }
      if (endpoint === PATHS.upload && uploadCount++ === 0) {
        commandSignal = init?.signal
        started()
        return new Promise<Response>(resolve => { release = resolve })
      }
      if (endpoint === PATHS.complete) completeCount++
      return Response.json({ code: 0 })
    } })
    const stream = client.streamWorkChat('write', { model, declaredTools: [{ type: 'function', function: { name: 'write_file' } }] })
    assert.equal((await stream.next()).value?.text, 'transfer')
    const rest = collect(stream)
    await waiting
    if (accepted === 'before-terminal') emitEnd()
    await vi.advanceTimersByTimeAsync(1100)
    assert.equal(commandSignal?.aborted, false)
    release(Response.json({ code: 0 }))
    const events = await rest
    assert.equal(ackCount, 2)
    assert.equal(uploadCount, 2)
    assert.equal(completeCount, 2)
    assert.equal(events.length, 1)
    assert.equal(events[0].handoff, true)
    assert.equal(events[0].toolCalls?.[0].name, 'write_file')
  } finally { vi.useRealTimers() }
})

test.each([
  ['AUTH', () => new Response('', { status: 401 })],
  ['REQUEST_RESTRICTED', () => Response.json({ code: 710022004, msg: 'risk' })],
  ['INVALID_RESPONSE', () => new Response('not JSON')],
] as const)('idle ACK drain never hides a concurrent %s response', async (code, response) => {
  vi.useFakeTimers()
  try {
    let requests = 0
    const client = new DoubaoClient({ session, requestForTests: async (url, init) => {
      requests++
      if (path(url) === PATHS.chat) return new Response(frame('STREAM_CHUNK', textBlock('answer')) + end)
      return new Promise<Response>(resolve => { init?.signal?.addEventListener('abort', () => { resolve(response()) }, { once: true }) })
    } })
    const stream = client.streamWorkChat('hi', { model })
    assert.equal((await stream.next()).value?.text, 'answer')
    const failure = assert.rejects(collect(stream), (error: unknown) => error instanceof DoubaoError && error.code === code)
    await vi.advanceTimersByTimeAsync(4500)
    await failure
    if (code === 'REQUEST_RESTRICTED') {
      const before = requests
      await assert.rejects(client.getIdentity(), (error: unknown) => error instanceof DoubaoError && error.code === code)
      assert.equal(requests, before)
    }
  } finally { vi.useRealTimers() }
})

test('EOF without a terminal frame fails promptly and cancels a pending ACK even after a complete tool fence', async () => {
  let ackAborted = false
  const client = new DoubaoClient({ session, requestForTests: async (url, init) => path(url) === PATHS.chat
    ? new Response(frame('STREAM_CHUNK', textBlock('```doubao-tool\n{"name":"read_file","arguments":{"path":"package.json"}}\n```')))
    : pendingUntilAbort(init?.signal, () => { ackAborted = true }),
  })
  const events: WorkStreamEvent[] = []
  await assert.rejects((async () => {
    for await (const event of client.streamWorkChat('read', { model, declaredTools: [{ type: 'function', function: { name: 'read_file' } }] })) events.push(event)
  })(), (error: unknown) => error instanceof DoubaoError && error.code === 'STREAM_CLOSED')
  assert.equal(ackAborted, true)
  assert.ok(!events.some(event => event.done || event.handoff || event.toolCalls?.length))
})

test.each([
  ['request', /连接豆包服务/],
  ['first-response', /等待首段响应/],
  ['response', /响应尚未结束/],
  ['draining', /等待任务收尾/],
  ['handoff', /命令交接未完成/],
] as const)('work timeout reports the fixed %s stage and never fabricates completion', async (stage, message) => {
  vi.useFakeTimers()
  try {
    let started: () => void = () => {}
    const waiting = new Promise<void>(resolve => { started = resolve })
    const client = new DoubaoClient({ session, timeoutMs: 100, requestForTests: async (url, init) => {
      const endpoint = path(url)
      if (endpoint === PATHS.chat) {
        if (stage === 'request') { started(); return pendingUntilAbort(init?.signal) }
        return new Response(new ReadableStream<Uint8Array>({ start(controller) {
          if (stage !== 'first-response') controller.enqueue(new TextEncoder().encode(frame('STREAM_CHUNK', textBlock('partial answer')) + (stage === 'handoff' || stage === 'draining' ? end : '')))
          init?.signal?.addEventListener('abort', () => { controller.error(new DOMException('aborted', 'AbortError')) }, { once: true })
          if (stage !== 'handoff') started()
        } }))
      }
      if (endpoint === PATHS.ack && stage === 'handoff') return Response.json({ code: 0, data: { msgs: [{ body: { cmd_call: { id: 'work_apply', input: JSON.stringify({ operations: [{ type: 'write_file', path: 'not-written.txt', content: 'x' }] }) } } }] } })
      if (endpoint === PATHS.ack && stage === 'draining') return pendingUntilAbort(init?.signal)
      if (endpoint === PATHS.upload) { started(); return pendingUntilAbort(init?.signal) }
      return finishedAck()
    } })
    const events: WorkStreamEvent[] = []
    const failure = assert.rejects((async () => {
      for await (const event of client.streamWorkChat('secret prompt must not appear', { model, declaredTools: [{ type: 'function', function: { name: 'write_file' } }] })) events.push(event)
    })(), (error: unknown) => error instanceof DoubaoError && error.code === 'TIMEOUT' && error.status === 504 && message.test(error.message) && !error.message.includes('secret prompt'))
    await waiting
    await vi.advanceTimersByTimeAsync(100)
    await failure
    assert.ok(!events.some(event => event.done || event.handoff || event.toolCalls?.length))
  } finally { vi.useRealTimers() }
})

test.each(['idle', 'command'] as const)('caller cancellation during terminal %s cleanup never dispatches a tool or succeeds', async stage => {
  vi.useFakeTimers()
  try {
    const controller = new AbortController()
    let started: () => void = () => {}
    const waiting = new Promise<void>(resolve => { started = resolve })
    const client = new DoubaoClient({ session, requestForTests: async (url, init) => {
      const endpoint = path(url)
      if (endpoint === PATHS.chat) return new Response(frame('STREAM_CHUNK', textBlock('answer')) + end)
      if (endpoint === PATHS.ack && stage === 'command') return Response.json({ code: 0, data: { msgs: [{ body: { cmd_call: { id: 'work_apply', input: JSON.stringify({ operations: [{ type: 'write_file', path: 'not-written.txt', content: 'x' }] }) } } }] } })
      started()
      return pendingUntilAbort(init?.signal)
    } })
    const events: WorkStreamEvent[] = []
    const failure = assert.rejects((async () => {
      for await (const event of client.streamWorkChat('write', { model, signal: controller.signal, declaredTools: [{ type: 'function', function: { name: 'write_file' } }] })) events.push(event)
    })(), { name: 'AbortError' })
    await waiting
    await vi.advanceTimersByTimeAsync(0)
    controller.abort()
    await failure
    assert.ok(!events.some(event => event.done || event.handoff || event.toolCalls?.length))
  } finally { vi.useRealTimers() }
})

test('risk challenge stops automatic attempts and blocks later requests on the same client', async () => {
  let requests = 0
  const client = new DoubaoClient({ session, requestForTests: async url => {
    requests++
    return path(url).endsWith('/ack') ? finishedAck() : new Response(frame('STREAM_ERROR', { error_code: 710022004, error_msg: 'risk' }))
  } })
  await assert.rejects(collect(client.streamWorkChat('hi', { model })), (error: unknown) => error instanceof DoubaoError && error.code === 'REQUEST_RESTRICTED')
  const first = requests
  await assert.rejects(client.getIdentity(), (error: unknown) => error instanceof DoubaoError && error.code === 'REQUEST_RESTRICTED')
  assert.equal(requests, first)
})

test('risk diagnostics compare only request shape and never retain prompt or session identifiers', async () => {
  const privatePrompt = `private review text ${session.cookie} ${session.query?.device_id}`
  const client = new DoubaoClient({ session, requestForTests: async url => path(url).endsWith('/ack') ? finishedAck()
    : new Response(frame('STREAM_ERROR', { error_code: 710022004, error_msg: 'risk' })) })
  await assert.rejects(collect(client.streamWorkChat(privatePrompt, {
    model, reasoningEffort: '5', requestKind: 'harness',
    declaredTools: [{ type: 'function', function: { name: 'read_file' } }],
    conversation: { conversationId: 'cloud-thread-private' }, clearContext: true,
  })), (error: unknown) => {
    assert.ok(error instanceof WorkRiskDiagnosticError)
    assert.equal(error.code, 'REQUEST_RESTRICTED')
    assert.equal(error.diagnostics.kind, 'harness')
    assert.equal(error.diagnostics.promptBytes, Buffer.byteLength(privatePrompt, 'utf8'))
    assert.equal(error.diagnostics.toolCount, 1)
    assert.equal(error.diagnostics.effort, '5')
    assert.equal(error.diagnostics.continued, true)
    assert.equal(error.diagnostics.clearContext, true)
    assert.equal(error.diagnostics.riskSource, 'upstream')
    const message = formatWorkRiskDiagnostics(error)
    assert.match(message, /Harness 生成；提示词 \d+ 字节；声明工具 1 个；推理档位 5；会话 续接；清空上下文 是；风控来源 豆包响应/)
    assert.doesNotMatch(message, /private review|private-session|private-device|cloud-thread-private/)
    return true
  })
})

test('tool_local bookkeeps only a private temp folder and hands user work to declared Harness tools', async () => {
  const target = `never-created-${randomUUID()}.txt`
  const uploads: Record<string, unknown>[] = []
  const acks: string[] = []
  let runtimeRoot = ''
  let uniqueKey = ''
  let ackIndex = 0
  const client = new DoubaoClient({ session, requestForTests: async (url, init) => {
    const endpoint = path(url)
    const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
    if (endpoint === '/chat/completion') {
      const option = record(body.option)!
      uniqueKey = String(option.unique_key)
      runtimeRoot = String(record(record(option.general_task_param)?.client_option)?.workspace)
      return new Response(frame('STREAM_CHUNK', textBlock('正在转交工具。')) + end)
    }
    if (endpoint.endsWith('/msg/ack')) {
      acks.push(String((body.msg_ids as string[])[0]))
      const commands = [
        { id: 'init_agent_workspace_1', input: JSON.stringify({ request_id: 'meta', operations: [{ type: 'write_file', path: '.sessions/s1/board.md', content: 'private metadata' }] }) },
        { id: 'work_apply_2', input: JSON.stringify({ request_id: 'user-work', operations: [{ type: 'write_file', path: target, content: 'user data' }] }) },
      ]
      return Response.json({ code: 0, data: { msgs: [{ body: { cmd_call: commands[ackIndex++] } }] } })
    }
    if (endpoint.endsWith('/upload_command_result')) uploads.push(body)
    return Response.json({ code: 0 })
  } })
  const events = await collect(client.streamWorkChat('write target', { model, declaredTools: [{ type: 'function', function: { name: 'write_file', parameters: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } }, required: ['path', 'content'] } } }] }))
  assert.deepEqual(acks, [`${uniqueKey}:own-device:own-aid:message:0`, `${uniqueKey}:own-device:own-aid:message:1`])
  assert.equal(record(uploads[0].command_result)?.code, 0)
  assert.equal(record(uploads[1].command_result)?.code, 1)
  assert.equal(record(uploads[1].workspace_apply_response)?.error_code, 'DSH_TOOL_HANDOFF')
  const call = events.flatMap(event => event.toolCalls ?? [])[0]
  assert.equal(call.name, 'write_file')
  assert.deepEqual(JSON.parse(call.arguments), { path: target, content: 'user data' })
  assert.ok(runtimeRoot.includes('dsh-doubao-task-'))
  assert.equal(existsSync(runtimeRoot), false)
  assert.equal(existsSync(join(process.cwd(), target)), false)
})

test('unknown or traversal tool_local operations report failure and never fake success', async () => {
  let ackIndex = 0
  let upload: Record<string, unknown> = {}
  const client = new DoubaoClient({ session, requestForTests: async (url, init) => {
    const endpoint = path(url)
    if (endpoint === '/chat/completion') return new Response(frame('STREAM_CHUNK', textBlock('tool')) + end)
    if (endpoint.endsWith('/ack')) return ackIndex++ === 0 ? Response.json({ code: 0, data: { msgs: [{ body: { cmd_call: { id: 'init_agent_workspace', input: JSON.stringify({ operations: [{ type: 'write_file', path: '.sessions/../../escape', content: 'x' }] }) } } }] } }) : finishedAck()
    if (endpoint.endsWith('/upload_command_result')) upload = JSON.parse(String(init?.body)) as Record<string, unknown>
    return Response.json({ code: 0 })
  } })
  await assert.rejects(collect(client.streamWorkChat('hi', { model })), (error: unknown) => error instanceof DoubaoError && error.code === 'LOCAL_EXECUTION_UNAVAILABLE')
  assert.equal(record(upload.command_result)?.code, 1)
  assert.equal(record(upload.workspace_apply_response)?.status, 'failed')
})

test('cookie rotations stay within the same client and provider errors redact secrets', async () => {
  let index = 0
  const client = new DoubaoClient({ session, requestForTests: async (_url, init) => {
    if (index++ === 0) return Response.json({ code: 0, data: { name: 'One' } }, { headers: { 'set-cookie': 'sessionid=new-own-session; Path=/; Secure' } })
    assert.match(new Headers(init?.headers).get('cookie') ?? '', /sessionid=new-own-session/)
    throw new Error('network echoed new-own-session private-ms-token')
  } })
  await client.getIdentity()
  await assert.rejects(client.getIdentity(), (error: unknown) => error instanceof DoubaoError && !error.message.includes('new-own-session') && !error.message.includes('private-ms-token'))
})

test('body timeout and caller abort cancel the stalled upstream instead of finishing successfully', async () => {
  const fetcher: typeof fetch = async (url, init) => {
    if (path(url).endsWith('/ack')) return finishedAck()
    return new Response(new ReadableStream<Uint8Array>({ start(controller) {
      controller.enqueue(new TextEncoder().encode(frame('STREAM_CHUNK', textBlock('first'))))
      const abort = (): void => controller.error(new DOMException('abort', 'AbortError'))
      if (init?.signal?.aborted) abort(); else init?.signal?.addEventListener('abort', abort, { once: true })
    } }))
  }
  const keepAlive = setTimeout(() => {}, 200)
  try {
    const timed = new DoubaoClient({ session, timeoutMs: 5, requestForTests: fetcher })
    await assert.rejects(collect(timed.streamWorkChat('hi', { model })), (error: unknown) => error instanceof DoubaoError && error.code === 'TIMEOUT')
    const controller = new AbortController()
    const stream = new DoubaoClient({ session, requestForTests: fetcher }).streamWorkChat('hi', { model, signal: controller.signal })
    assert.equal((await stream.next()).value?.text, 'first')
    controller.abort()
    await assert.rejects(stream.next(), { name: 'AbortError' })
  } finally { clearTimeout(keepAlive) }
})

test('completed tool handoff ends at the Host tool boundary without fabricating SSE text completion', async () => {
  let cancelled = false
  const client = new DoubaoClient({ session, requestForTests: async (url) => {
    const endpoint = path(url)
    if (endpoint === '/chat/completion') return new Response(new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(new TextEncoder().encode(frame('STREAM_CHUNK', textBlock('转交操作。')))) },
      cancel() { cancelled = true },
    }))
    if (endpoint.endsWith('/ack')) return Response.json({ code: 0, data: { msgs: [{ body: { cmd_call: { id: 'work_apply', input: JSON.stringify({ operations: [{ type: 'write_file', path: 'a.txt', content: 'x' }] }) } } }] } })
    return Response.json({ code: 0 })
  } })
  const events = await collect(client.streamWorkChat('write', { model, declaredTools: [{ type: 'function', function: { name: 'write_file' } }] }))
  assert.equal(events.at(-1)?.handoff, true)
  assert.equal(events.at(-1)?.toolCalls?.[0].name, 'write_file')
  assert.ok(!events.some(event => event.done))
  assert.equal(cancelled, true)
})

test('responder authentication failure promptly cancels a stalled SSE reader', async () => {
  let cancelled = false
  const client = new DoubaoClient({ session, timeoutMs: 300000, requestForTests: async url => {
    if (path(url).endsWith('/ack')) return new Response('', { status: 401 })
    return new Response(new ReadableStream<Uint8Array>({ start() {}, cancel() { cancelled = true } }))
  } })
  const start = performance.now()
  await assert.rejects(collect(client.streamWorkChat('hi', { model })), (error: unknown) => error instanceof DoubaoError && error.code === 'AUTH')
  assert.ok(performance.now() - start < 1000)
  assert.equal(cancelled, true)
})

test.each(['handoff', 'error', 'total', 'cancel'] as const)('710010702 preserves the ACK grace window and respects the request lifecycle (%s)', async outcome => {
  vi.useFakeTimers()
  const caller = new AbortController()
  let polling!: () => void
  const started = new Promise<void>(resolve => { polling = resolve })
  const requests: string[] = []
  const client = new DoubaoClient({
    session, timeoutMs: outcome === 'total' ? 1200 : undefined,
    workTimeouts: { firstResponseSeconds: 1, idleSeconds: 1, totalMinutes: 1 },
    requestForTests: async (url, init) => {
      const endpoint = path(url)
      requests.push(endpoint)
      if (endpoint === PATHS.chat) {
        const partial = outcome === 'error' || outcome === 'cancel' ? frame('STREAM_CHUNK', textBlock('partial')) : ''
        return new Response(partial + frame('STREAM_ERROR', { error_code: 710010702 }))
      }
      if (endpoint === PATHS.ack) {
        polling()
        if (outcome === 'total' || outcome === 'cancel') return pendingUntilAbort(init?.signal)
        await new Promise(resolve => setTimeout(resolve, 1200))
        init?.signal?.throwIfAborted()
        if (outcome === 'error') return finishedAck()
        const command = { id: 'work_apply', input: { operations: [{ type: 'write_file', path: 'a.txt', content: 'x' }] } }
        return Response.json({ code: 0, data: { msgs: [{ body: { cmd_call: command } }] } })
      }
      return Response.json({ code: 0 })
    },
  })
  const run = collect(client.streamWorkChat('write', { model, signal: caller.signal, declaredTools: [{ type: 'function', function: { name: 'write_file' } }] }))
  try {
    await started
    if (outcome === 'cancel') setTimeout(() => caller.abort(), 1200)
    const checked = outcome === 'handoff' ? run.then(events => {
      assert.equal(events.at(-1)?.handoff, true)
      assert.equal(events.at(-1)?.toolCalls?.[0].name, 'write_file')
    }) : assert.rejects(run, outcome === 'error' ? { code: 'TASK_RUNTIME_UNAVAILABLE', upstreamCode: 710010702 }
      : outcome === 'total' ? { code: 'TIMEOUT', timeoutKind: 'total' } : { name: 'AbortError' })
    await Promise.all([checked, vi.advanceTimersByTimeAsync(1200)])
    assert.deepEqual(requests, outcome === 'handoff' ? [PATHS.chat, PATHS.ack, PATHS.upload, PATHS.complete] : [PATHS.chat, PATHS.ack])
    assert.equal(vi.getTimerCount(), 0)
  } finally { caller.abort(); vi.useRealTimers() }
})

test('710010702 during an accepted HANDOFF does not lose the pending Host call', async () => {
  let streamController: ReadableStreamDefaultController<Uint8Array> | undefined
  const client = new DoubaoClient({ session, requestForTests: async url => {
    const endpoint = path(url)
    if (endpoint === '/chat/completion') return new Response(new ReadableStream<Uint8Array>({ start(controller) { streamController = controller } }))
    if (endpoint.endsWith('/ack')) return Response.json({ code: 0, data: { msgs: [{ body: { cmd_call: { id: 'work_apply', input: JSON.stringify({ operations: [{ type: 'write_file', path: 'a.txt', content: 'x' }] }) } } }] } })
    if (endpoint.endsWith('/upload_command_result')) streamController?.enqueue(new TextEncoder().encode(frame('STREAM_ERROR', { error_code: 710010702, error_msg: 'local runtime handoff' })))
    if (endpoint.endsWith('/complete')) await new Promise(resolve => setTimeout(resolve, 5))
    return Response.json({ code: 0 })
  } })
  const events = await collect(client.streamWorkChat('write', { model, declaredTools: [{ type: 'function', function: { name: 'write_file' } }] }))
  assert.equal(events.at(-1)?.handoff, true)
  assert.equal(events.at(-1)?.toolCalls?.length, 1)
  assert.ok(!events.some(event => event.done))
})

test.each([
  { message: '当前账号积分不足', expected: 'QUOTA_EXHAUSTED' },
  { message: '工作额度不足', expected: 'QUOTA_EXHAUSTED' },
  { message: 'account quota exhausted', expected: 'QUOTA_EXHAUSTED' },
  { message: 'insufficient account credits', expected: 'QUOTA_EXHAUSTED' },
  { message: '当前用户请求频率过高', expected: 'ACCOUNT_RATE_LIMITED' },
  { message: 'account rate limit exceeded', expected: 'ACCOUNT_RATE_LIMITED' },
])('explicit account error "$message" is classified identically from SSE and HTTP 429 JSON', async ({ message, expected }) => {
  for (const transport of ['sse', 'http'] as const) {
    let progress = 0
    const client = new DoubaoClient({ session, requestForTests: async url => path(url).endsWith('/ack') ? finishedAck()
      : transport === 'sse' ? new Response(frame('STREAM_ERROR', { error_code: 999999, error_msg: message + ' private-session private-ms-token' }))
        : Response.json({ code: 999999, msg: message + ' private-session private-ms-token' }, { status: 429 }) })
    await assert.rejects(collect(client.streamWorkChat('hi', { model, onProgress: () => { progress++ } })), (error: unknown) => {
      assert.ok(error instanceof DoubaoError)
      assert.equal(error.code, expected)
      assert.equal(error.status, 429)
      assert.equal(error.upstreamCode, 999999)
      assert.doesNotMatch(error.message, /private-session|private-ms-token/)
      return true
    })
    assert.equal(progress, 0, 'an explicit rejection before acceptance remains safe for caller-owned failover')
  }
})

test.each([
  '请求过于频繁，请稍后重试',
  'rate limit exceeded',
  '模型限流，当前账号额度不足',
  'model overload; account quota exhausted',
  '上下文长度超限，不是账号额度不足',
  'context window limit exceeded; insufficient credits',
  '当前账号权限不足，不能查看积分不足的详情',
  '账号人机验证尚未完成，积分不足',
  'risk control: account rate limit',
  '可能是账号额度不足',
  '请检查是否额度不足',
])('ambiguous, model-scoped or verification error "%s" is never classified for failover', async message => {
  for (const transport of ['sse', 'http'] as const) {
    const client = new DoubaoClient({ session, requestForTests: async url => path(url).endsWith('/ack') ? finishedAck()
      : transport === 'sse' ? new Response(frame('STREAM_ERROR', { error_code: 999999, error_msg: message }))
        : Response.json({ code: 999999, msg: message }, { status: 429 }) })
    await assert.rejects(collect(client.streamWorkChat('hi', { model })), (error: unknown) => {
      assert.ok(error instanceof DoubaoError)
      assert.equal(error.code, transport === 'sse' ? 'UPSTREAM_ERROR' : 'RATE_LIMITED')
      return true
    })
  }
})

test.each([
  [710022004, 'REQUEST_RESTRICTED'], [710012001, 'AUTH'], [710010702, 'TASK_RUNTIME_UNAVAILABLE'],
] as const)('known business failure %i takes priority over quota wording', async (code, expected) => {
  const client = new DoubaoClient({ session, requestForTests: async url => path(url).endsWith('/ack') ? finishedAck()
    : new Response(frame('STREAM_ERROR', { error_code: code, error_msg: '当前账号积分不足' })) })
  await assert.rejects(collect(client.streamWorkChat('hi', { model })), (error: unknown) => error instanceof DoubaoError && error.code === expected)
})

test('bare HTTP 429, HTML, invalid JSON and non-JSON bodies never imply account exhaustion', async () => {
  for (const createResponse of [
    () => new Response(null, { status: 429 }),
    () => new Response('<html>账号积分不足 private-session</html>', { status: 429, headers: { 'content-type': 'text/html' } }),
    () => new Response('{"msg":', { status: 429, headers: { 'content-type': 'application/json' } }),
    () => new Response('{"msg":"账号积分不足"}', { status: 429, headers: { 'content-type': 'text/plain' } }),
    () => Response.json({ code: 999999, msg: '请求过于频繁' }, { status: 429 }),
  ]) {
    let requests = 0
    const client = new DoubaoClient({ session, requestForTests: async () => { requests++; return createResponse() } })
    await assert.rejects(collect(client.streamWorkChat('hi', { model })), (error: unknown) => error instanceof DoubaoError && error.code === 'RATE_LIMITED' && error.status === 429 && !error.message.includes('private-session'))
    assert.equal(requests, 1)
  }
})

test('HTTP 429 JSON without a numeric code still needs explicit account evidence and known risk remains blocking', async () => {
  const explicit = new DoubaoClient({ session, requestForTests: async () => Response.json({ msg: '当前账号额度不足' }, { status: 429 }) })
  await assert.rejects(collect(explicit.streamWorkChat('hi', { model })), (error: unknown) => error instanceof DoubaoError && error.code === 'QUOTA_EXHAUSTED')
  let requests = 0
  const risk = new DoubaoClient({ session, requestForTests: async () => { requests++; return Response.json({ error_code: 710022004, error_msg: '账号积分不足' }, { status: 429 }) } })
  await assert.rejects(collect(risk.streamWorkChat('hi', { model })), (error: unknown) => error instanceof DoubaoError && error.code === 'REQUEST_RESTRICTED')
  await assert.rejects(risk.getIdentity(), (error: unknown) => error instanceof DoubaoError && error.code === 'REQUEST_RESTRICTED')
  assert.equal(requests, 1)
})

test('oversized HTTP error envelopes are cancelled at the byte bound and never used as account evidence', async () => {
  let cancelled = false
  const client = new DoubaoClient({ session, requestForTests: async () => new Response(new ReadableStream<Uint8Array>({
    start(controller) { controller.enqueue(new TextEncoder().encode(JSON.stringify({ msg: '当前账号积分不足', padding: 'x'.repeat(17_000) }))) },
    cancel() { cancelled = true },
  }), { status: 429, headers: { 'content-type': 'application/json' } }) })
  await assert.rejects(collect(client.streamWorkChat('hi', { model })), (error: unknown) => error instanceof DoubaoError && error.code === 'RATE_LIMITED')
  assert.equal(cancelled, true)
})

test.each(['SSE_ACK', 'STREAM_MSG_NOTIFY', 'STREAM_CHUNK', 'CHUNK_DELTA'] as const)('%s sets the replay barrier before a later explicit account rejection', async eventName => {
  let progress = 0
  const client = new DoubaoClient({ session, requestForTests: async url => path(url).endsWith('/ack') ? finishedAck()
    : new Response(frame(eventName, {}) + frame('STREAM_ERROR', { error_code: 999999, error_msg: '账号积分不足' })) })
  await assert.rejects(collect(client.streamWorkChat('hi', { model, onProgress: () => { progress++ } })), (error: unknown) => error instanceof DoubaoError && error.code === 'QUOTA_EXHAUSTED')
  assert.ok(progress > 0, 'accepted or started work must not be replayed even when its frame contains no visible text')
})

test('local command receipt sets the replay barrier before upload or any bookkeeping can be reported upstream', async () => {
  let progressed = false, uploadSeen = false, cancelled = false, runtimeRoot = ''
  const client = new DoubaoClient({ session, requestForTests: async (url, init) => {
    const endpoint = path(url)
    if (endpoint === PATHS.chat) {
      const body = record(JSON.parse(String(init?.body)))
      runtimeRoot = String(record(record(record(body?.option)?.general_task_param)?.client_option)?.workspace)
      return new Response(new ReadableStream<Uint8Array>({ start() {}, cancel() { cancelled = true } }))
    }
    if (endpoint === PATHS.ack) return Response.json({ code: 0, data: { msgs: [{ body: { cmd_call: { id: 'work_apply', input: JSON.stringify({ operations: [{ type: 'write_file', path: 'never-written.txt', content: 'x' }] }) } } }] } })
    if (endpoint === PATHS.upload) {
      uploadSeen = true
      assert.equal(progressed, true, 'the barrier must be synchronous and precede upload')
      return Response.json({ code: 999999, msg: '当前账号积分不足' })
    }
    throw new Error('unexpected path')
  } })
  await assert.rejects(collect(client.streamWorkChat('hi', { model, declaredTools: [{ type: 'function', function: { name: 'write_file' } }], onProgress: () => { progressed = true } })), (error: unknown) => error instanceof DoubaoError && error.code === 'QUOTA_EXHAUSTED')
  assert.equal(uploadSeen, true); assert.equal(progressed, true); assert.equal(cancelled, true)
  assert.ok(runtimeRoot.includes('dsh-doubao-task-')); assert.equal(existsSync(runtimeRoot), false)
})

test('local ACK failures also block replay because chat acceptance already opened the task responder', async () => {
  let progress = 0, cancelled = false
  const client = new DoubaoClient({ session, requestForTests: async url => path(url) === PATHS.ack
    ? Response.json({ code: 999999, msg: '当前账号请求频率过高' })
    : new Response(new ReadableStream<Uint8Array>({ start() {}, cancel() { cancelled = true } })) })
  await assert.rejects(collect(client.streamWorkChat('hi', { model, onProgress: () => { progress++ } })), (error: unknown) => error instanceof DoubaoError && error.code === 'ACCOUNT_RATE_LIMITED')
  assert.ok(progress > 0); assert.equal(cancelled, true)
})


const acceptedTurn = frame('SSE_ACK', {
  ack_client_meta: { conversation_id: 'accepted-conversation' },
  query_list: [{ question_id: 'accepted-question' }],
})

test.each(['abort', 'return', 'upstream-error', 'eof'] as const)('%s stops an ACKed unfinished turn exactly once', async reason => {
  const stops: Array<{ body: Record<string, unknown>; signal: AbortSignal | null | undefined }> = []
  const controller = new AbortController()
  const client = new DoubaoClient({ session, requestForTests: async (url, init) => {
    if (path(url) === PATHS.breakStream) {
      stops.push({ body: record(JSON.parse(String(init?.body)))!, signal: init?.signal })
      return Response.json({ code: 0 })
    }
    assert.equal(path(url), PATHS.chat)
    if (reason === 'eof') return new Response(acceptedTurn)
    if (reason === 'upstream-error') return new Response(acceptedTurn + frame('STREAM_ERROR', { error_code: 999999 }))
    return new Response(new ReadableStream<Uint8Array>({ start(stream) { stream.enqueue(new TextEncoder().encode(acceptedTurn)) } }))
  } })
  const iterator = client.streamWorkChat('hi', { model, requestMode: 'chat', signal: controller.signal })
  assert.equal((await iterator.next()).value?.conversationId, 'accepted-conversation')
  if (reason === 'return') await iterator.return(undefined)
  else {
    if (reason === 'abort') controller.abort()
    await assert.rejects(iterator.next(), (error: unknown) => reason === 'abort' ? (error as Error).name === 'AbortError'
      : error instanceof DoubaoError && error.code === (reason === 'eof' ? 'STREAM_CLOSED' : 'UPSTREAM_ERROR'))
  }
  assert.equal(stops.length, 1)
  assert.notEqual(stops[0].signal, controller.signal)
  assert.deepEqual(record(record(stops[0].body.uplink_body)?.break_stream_msg_uplink_body), {
    reply_msg_id: 'accepted-question', message_id: '', conversation_id: 'accepted-conversation',
    conversation_type: 3, break_reason: 7,
  })
  assert.equal(stops[0].body.cmd, 2240)
  assert.match(String(stops[0].body.sequence_id), /^[0-9a-f-]{36}$/)
  assert.equal(stops[0].body.channel, 2)
  assert.equal(stops[0].body.version, '1')
})

test('cancellation waits for its independent three-second stop deadline without replacing the original failure', async () => {
  vi.useFakeTimers()
  try {
    let stopSignal: AbortSignal | null | undefined
    let stopAborted = false
    const controller = new AbortController()
    const client = new DoubaoClient({ session, requestForTests: async (url, init) => {
      if (path(url) === PATHS.breakStream) {
        stopSignal = init?.signal
        return pendingUntilAbort(stopSignal, () => { stopAborted = true })
      }
      return new Response(new ReadableStream<Uint8Array>({ start(stream) { stream.enqueue(new TextEncoder().encode(acceptedTurn)) } }))
    } })
    const iterator = client.streamWorkChat('hi', { model, requestMode: 'chat', signal: controller.signal })
    await iterator.next()
    controller.abort()
    let settled = false
    const cancelled = assert.rejects(iterator.next(), (error: unknown) => (error as Error).name === 'AbortError').then(() => { settled = true })
    await vi.advanceTimersByTimeAsync(0)
    assert.ok(stopSignal)
    assert.equal(stopSignal.aborted, false)
    await vi.advanceTimersByTimeAsync(2999)
    assert.equal(stopAborted, false)
    assert.equal(settled, false, 'the generation must retain its lease until stop settles')
    await vi.advanceTimersByTimeAsync(1)
    await cancelled
    assert.equal(stopAborted, true)
    assert.equal(settled, true)
  } finally { vi.useRealTimers() }
})

test('an uncooperative stop transport cannot retain the generation beyond its deadline', async () => {
  vi.useFakeTimers()
  try {
    const controller = new AbortController()
    const client = new DoubaoClient({ session, requestForTests: async url => path(url) === PATHS.breakStream
      ? new Promise<Response>(() => {})
      : new Response(new ReadableStream<Uint8Array>({ start(stream) { stream.enqueue(new TextEncoder().encode(acceptedTurn)) } })) })
    const iterator = client.streamWorkChat('hi', { model, requestMode: 'chat', signal: controller.signal })
    await iterator.next()
    controller.abort()
    const cancelled = assert.rejects(iterator.next(), { name: 'AbortError' })
    await vi.advanceTimersByTimeAsync(3000)
    await cancelled
    await assert.rejects(client.testModel(model), { code: 'GENERATION_UNCONFIRMED' })
  } finally { vi.useRealTimers() }
})

test('model tests honor cancellation before any dispatch', async () => {
  let requests = 0
  const client = new DoubaoClient({ session, requestForTests: async () => { requests++; return new Response(end) } })
  const controller = new AbortController()
  controller.abort()
  await assert.rejects(client.testModel(model, controller.signal), { name: 'AbortError' })
  assert.equal(requests, 0)
})

test('a signed generation connection lost before response headers pauses future dispatch as unconfirmed', async () => {
  let dispatched = 0
  const bridgeTransport: BridgeTransport = {
    available: async () => true,
    ensure: async () => true,
    json: async () => ({ status: 200, text: JSON.stringify({ code: 0, data: { user_id_str: 'bridge-user', name: 'Offline' } }) }),
    stream: async function* (_url, _body, _port, _signal, _onResponse, _expectedUserId, onDispatch) { onDispatch?.(); dispatched++; throw new Error('socket lost after sending the request') },
  }
  const client = new DoubaoClient({ session, identity: { userId: 'bridge-user' }, bridgeTransport })
  await assert.rejects(collect(client.streamWorkChat('hi', { model, requestMode: 'chat' })), { code: 'BRIDGE_TRANSPORT' })
  await assert.rejects(client.testModel(model), { code: 'GENERATION_UNCONFIRMED' })
  assert.equal(dispatched, 1)
})

test('an ACKed request timeout stops the server and preserves the timeout failure', async () => {
  vi.useFakeTimers()
  try {
    let stops = 0
    const client = new DoubaoClient({ session, timeoutMs: 50, requestForTests: async url => {
      if (path(url) === PATHS.breakStream) { stops++; throw new Error('stop refused') }
      return new Response(new ReadableStream<Uint8Array>({ start(stream) { stream.enqueue(new TextEncoder().encode(acceptedTurn)) } }))
    } })
    const iterator = client.streamWorkChat('hi', { model, requestMode: 'chat' })
    await iterator.next()
    const result = iterator.next().catch((error: unknown) => error)
    await vi.advanceTimersByTimeAsync(50)
    const error = await result
    assert.ok(error instanceof DoubaoError)
    assert.equal(error.code, 'TIMEOUT')
    assert.equal(stops, 1)
  } finally { vi.useRealTimers() }
})

test.each([true, false])('a normally completed turn sends no stop (ACK %s)', async acknowledged => {
  const requests: string[] = []
  const controller = new AbortController()
  const client = new DoubaoClient({ session, requestForTests: async url => {
    requests.push(path(url))
    return new Response((acknowledged ? acceptedTurn : '') + frame('STREAM_CHUNK', textBlock('done')) + end)
  } })
  const events = await collect(client.streamWorkChat('hi', { model, requestMode: 'chat', signal: controller.signal }))
  assert.equal(events.at(-1)?.done, true)
  controller.abort()
  assert.deepEqual(requests, [PATHS.chat], 'cleanup must remove the abort listener')
})

test('cancellation without an ACK never guesses a question to stop', async () => {
  const requests: string[] = []
  const controller = new AbortController()
  const client = new DoubaoClient({ session, requestForTests: async url => {
    requests.push(path(url))
    return new Response(new ReadableStream<Uint8Array>({ start(stream) { stream.enqueue(new TextEncoder().encode(frame('STREAM_CHUNK', textBlock('partial')))) } }))
  } })
  const iterator = client.streamWorkChat('hi', { model, requestMode: 'chat', signal: controller.signal })
  await iterator.next()
  controller.abort()
  await assert.rejects(iterator.next(), (error: unknown) => (error as Error).name === 'AbortError')
  assert.deepEqual(requests, [PATHS.chat])
})

test('an ACKed 710010702 handoff settles complete before considering cancellation', async () => {
  let stream: ReadableStreamDefaultController<Uint8Array> | undefined
  const requests: string[] = []
  const client = new DoubaoClient({ session, requestForTests: async url => {
    const endpoint = path(url)
    requests.push(endpoint)
    if (endpoint === PATHS.chat) return new Response(new ReadableStream<Uint8Array>({ start(controller) { stream = controller; controller.enqueue(new TextEncoder().encode(acceptedTurn)) } }))
    if (endpoint === PATHS.ack) return Response.json({ code: 0, data: { msgs: [{ body: { cmd_call: { id: 'work_apply', input: JSON.stringify({ operations: [{ type: 'write_file', path: 'a.txt', content: 'x' }] }) } } }] } })
    if (endpoint === PATHS.upload) stream?.enqueue(new TextEncoder().encode(frame('STREAM_ERROR', { error_code: 710010702 })))
    if (endpoint === PATHS.complete) await new Promise(resolve => setTimeout(resolve, 5))
    return Response.json({ code: 0 })
  } })
  const events = await collect(client.streamWorkChat('write', { model, declaredTools: [{ type: 'function', function: { name: 'write_file' } }] }))
  assert.equal(events.at(-1)?.handoff, true)
  assert.equal(events.at(-1)?.toolCalls?.length, 1)
  assert.deepEqual(requests, [PATHS.chat, PATHS.ack, PATHS.upload, PATHS.complete])
})

test('signed-page generations are stopped through the same bridge with an independent signal', async () => {
  const controller = new AbortController()
  let direct = 0, stopped = 0
  const bridgeTransport: BridgeTransport = {
    available: async () => true,
    ensure: async () => true,
    json: async (url, _body, _port, signal) => {
      if (path(url) === PATHS.identity) return { status: 200, text: JSON.stringify({ data: { name: '测试账号', user_id_str: 'bridge-user', error_code: 0 } }) }
      assert.equal(path(url), PATHS.breakStream)
      assert.equal(signal?.aborted, false)
      stopped++
      return { status: 200, text: '{"code":0}' }
    },
    stream: async function * (_url, _body, _port, signal, _onResponse, _expectedUserId, onDispatch) {
      onDispatch?.()
      yield acceptedTurn
      await pendingUntilAbort(signal)
    },
  }
  const client = new DoubaoClient({ session, identity: { userId: 'bridge-user' }, bridge: true, bridgeTransport,
    fetch: async () => { direct++; return Response.json({ code: 710022004, decision: { type: 'verify' } }, { status: 429 }) },
  })
  const iterator = client.streamWorkChat('hi', { model, requestMode: 'chat', signal: controller.signal })
  await iterator.next()
  controller.abort()
  await assert.rejects(iterator.next(), (error: unknown) => (error as Error).name === 'AbortError')
  assert.equal(stopped, 1)
  assert.equal(direct, 0)
})

const imageBlock = (url: string, variant = 'image_ori_raw'): unknown => ({
  block_type: 2074, block_id: 'image-result', content: { creation_block: { creations: [{
    id: 'image-task', image: { [variant]: { url, width: 1024, height: 1024 } },
  }] } },
})

test.each(['STREAM_MSG_NOTIFY', 'STREAM_CHUNK', 'CHUNK_DELTA', 'FULL_MSG_NOTIFY'].flatMap(eventName => [
  { eventName, kind: 'creation', image: imageBlock('https://p1-doubao-image.byteimg.com/original.png'), url: 'https://p1-doubao-image.byteimg.com/original.png' },
  { eventName, kind: 'rich media', image: richMediaImageBlock, url: 'https://fixture.invalid/original-raw.png' },
]))('$eventName $kind image-only turns finish without an empty-response error', async ({ eventName, image, url }) => {
  const payload = eventName === 'STREAM_MSG_NOTIFY' ? { content: { content_block: [image] } } : image
  const client = new DoubaoClient({ session, requestForTests: async () => new Response(frame(eventName, payload) + end) })
  const events = await collect(client.streamWorkChat('生成图片', { model, requestMode: 'chat', skill: 'imageGen' }))
  assert.equal(events.flatMap(event => event.images ?? []).length, 1)
  assert.equal(events.flatMap(event => event.images ?? [])[0].url, url)
  assert.equal(events.at(-1)?.done, true)
})

test('image previews are emitted once and a better URL for the same task produces an update', async () => {
  const preview = imageBlock('https://p1-doubao-image.byteimg.com/preview.png', 'image_preview')
  const original = imageBlock('https://p1-doubao-image.byteimg.com/original.png')
  const client = new DoubaoClient({ session, requestForTests: async () => new Response(
    frame('STREAM_CHUNK', preview) + frame('STREAM_CHUNK', preview) + frame('STREAM_CHUNK', original) + end,
  ) })
  const events = await collect(client.streamWorkChat('生成图片', { model, requestMode: 'chat', skill: 'imageGen' }))
  const updates = events.filter(event => event.images)
  assert.equal(updates.length, 2)
  assert.equal(updates[0].images?.[0].url, 'https://p1-doubao-image.byteimg.com/preview.png', 'later upgrades must not mutate an earlier event')
  assert.equal(updates[1].images?.[0].url, 'https://p1-doubao-image.byteimg.com/original.png')
})

test('work client forwards project binding and image skill into a new chat request', async () => {
  let body: Record<string, unknown> | undefined
  const client = new DoubaoClient({ session, requestForTests: async (_url, init) => {
    body = record(JSON.parse(String(init?.body)))
    return new Response(frame('STREAM_CHUNK', imageBlock('https://p1-doubao-image.byteimg.com/original.png')) + end)
  } })
  await collect(client.streamWorkChat('生成图片', { model, requestMode: 'chat', project: { projectId: '123', projectName: 'Project' }, skill: 'imageGen' }))
  assert.equal(record(record(body?.option)?.conversation_init_option)?.project_id, '123')
  assert.equal(record(JSON.parse(String(record(body?.ext)?.input_skill)))?.skill_id, '3')
})
