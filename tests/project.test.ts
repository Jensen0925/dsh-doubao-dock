import { test, vi } from 'vitest'
import assert from 'node:assert/strict'
import { DoubaoClient, DoubaoError } from '../src/doubao/client.js'
import { parseCreatedProject, parseProjectList } from '../src/doubao/project.js'

const session = { cookie: 'sessionid=project-fixture', userAgent: 'Offline Project', referer: 'https://www.doubao.com/chat/', capturedAt: '2026-12-06T00:00:00.000Z' }

test('parses visible projects and drops tombstones', () => {
  const projects = parseProjectList({ downlink_body: { list_projects_downlink_body: { projects: [
    { project_id: 'p1', name: 'Alpha', conversation_count: 2, status: 1 },
    { project_id: 'p2', name: 'Deleted', status: 0 },
    { project_id: '', name: 'Invalid' },
  ] } } })
  assert.deepEqual(projects, [{ projectId: 'p1', name: 'Alpha', conversationCount: 2 }])
})

test('parses the project returned by create', () => {
  assert.deepEqual(parseCreatedProject({ downlink_body: { create_project_downlink_body: { project: { project_id: 'p2', name: 'Beta' } } } }), {
    projectId: 'p2', name: 'Beta', conversationCount: 0,
  })
  assert.throws(() => parseCreatedProject({ downlink_body: { create_project_downlink_body: {} } }))
})

test('finds an existing project by exact name without creating another', async () => {
  const calls: Array<{ url: string; init: RequestInit }> = []
  const client = new DoubaoClient({
    session, bridge: false, desktopIdentity: false,
    requestForTests: async (input, init) => {
      calls.push({ url: String(input), init: init ?? {} })
      return Response.json({ status_code: 0, downlink_body: { list_projects_downlink_body: { projects: [{ project_id: 'p1', name: 'Alpha', status: 1 }] } } })
    },
  })
  const project = await client.resolveProjectByName('  Alpha  ', new AbortController().signal)
  assert.equal(project.projectId, 'p1')
  assert.equal(calls.length, 1)
  assert.match(String(calls[0].init.headers && (calls[0].init.headers as Record<string, string>)['content-type']), /encoding=utf-8/)
  assert.equal(JSON.parse(String(calls[0].init.body)).cmd, 4605)
})

test('creates a missing project on first use', async () => {
  const cmds: number[] = []
  const client = new DoubaoClient({
    session, bridge: false, desktopIdentity: false,
    requestForTests: async (_input, init) => {
      const body = JSON.parse(String(init?.body))
      cmds.push(body.cmd)
      if (body.cmd === 4605) return Response.json({ status_code: 0, downlink_body: { list_projects_downlink_body: { projects: [] } } })
      assert.deepEqual(body.uplink_body.create_project_uplink_body, { name: 'Beta' })
      return Response.json({ status_code: 0, downlink_body: { create_project_downlink_body: { project: { project_id: 'p2', name: 'Beta' } } } })
    },
  })
  const project = await client.resolveProjectByName('Beta', new AbortController().signal)
  assert.deepEqual(project, { projectId: 'p2', name: 'Beta', conversationCount: 0 })
  assert.deepEqual(cmds, [4605, 4600])
})

test('surfaces a project service refusal without leaking the response body', async () => {
  const client = new DoubaoClient({
    session, bridge: false, desktopIdentity: false,
    requestForTests: async () => Response.json({ status_code: 710010702, status_desc: 'private upstream text' }),
  })
  await assert.rejects(client.resolveProjectByName('Alpha', new AbortController().signal), (error: unknown) => {
    assert.ok(error instanceof DoubaoError)
    assert.equal(error.code, 'PROJECT_REQUEST_FAILED')
    assert.doesNotMatch(error.message, /private upstream text/)
    return true
  })
})

const listResponse = (projects: unknown[], pagination: Record<string, unknown> = {}) => Response.json({
  status_code: 0, downlink_body: { list_projects_downlink_body: { projects, ...pagination } },
})

test.each([0, 123, Number.MAX_SAFE_INTEGER, '9007199254740993'])('preserves the exact project id %j across list, lookup and creation', async project_id => {
  const project = { project_id, name: ' Alpha ', status: '1', conversation_count: '3' }
  const commands: number[] = []
  const client = new DoubaoClient({
    session, bridge: false, desktopIdentity: false,
    requestForTests: async (_input, init) => {
      commands.push(JSON.parse(String(init?.body)).cmd)
      return listResponse([{ status: '0' }, project])
    },
  })
  assert.deepEqual(await client.resolveProjectByName('Alpha', new AbortController().signal),
    { projectId: String(project_id), name: 'Alpha', conversationCount: 3 })
  assert.deepEqual(commands, [4605])
  assert.equal(parseCreatedProject({ downlink_body: { create_project_downlink_body: { project } } }).projectId, String(project_id))
})

test.each([
  null, {}, { project_id: 'p1' }, { project_id: 'p1', name: '  ' }, { project_id: 'p1', name: 42 },
  { project_id: 'p1', name: 'Al\u0000pha' }, { project_id: 'p1', name: 'Alpha', status: 'unknown' },
  { project_id: Number.MAX_SAFE_INTEGER + 1, name: 'Alpha' }, { project_id: ' ', name: 'Alpha' },
  { project_id: -1, name: 'Alpha' }, { project_id: 1.5, name: 'Alpha' },
])('an incomplete active row on a later page never causes project creation: %j', async bad => {
  const commands: number[] = []
  const client = new DoubaoClient({
    session, bridge: false, desktopIdentity: false,
    requestForTests: async (_input, init) => {
      commands.push(JSON.parse(String(init?.body)).cmd)
      return commands.length === 1
        ? listResponse([{ project_id: 'other', name: 'Other' }], { has_more: true, next_cursor: 'second' })
        : listResponse([bad])
    },
  })
  await assert.rejects(client.resolveProjectByName('Alpha', new AbortController().signal), { code: 'PROJECT_INVALID_RESPONSE' })
  assert.deepEqual(commands, [4605, 4605])
})

test('a tombstone needs no other metadata and does not block creating a replacement', async () => {
  const commands: number[] = []
  const client = new DoubaoClient({
    session, bridge: false, desktopIdentity: false,
    requestForTests: async (_input, init) => {
      const { cmd } = JSON.parse(String(init?.body))
      commands.push(cmd)
      return cmd === 4605 ? listResponse([{ status: 0 }, { status: '0', name: 'Alpha' }])
        : Response.json({ status_code: 0, downlink_body: { create_project_downlink_body: { project: { project_id: 8, name: 'Alpha' } } } })
    },
  })
  assert.equal((await client.resolveProjectByName('Alpha', new AbortController().signal)).projectId, '8')
  assert.deepEqual(commands, [4605, 4600])
})

test('searches later project pages before deciding whether to create', async () => {
  const commands: number[] = []
  const cursors: unknown[] = []
  const client = new DoubaoClient({
    session, bridge: false, desktopIdentity: false,
    requestForTests: async (_input, init) => {
      const body = JSON.parse(String(init?.body))
      commands.push(body.cmd)
      const cursor = body.uplink_body.list_projects_uplink_body.cursor
      cursors.push(cursor)
      return cursor === undefined
        ? listResponse(Array.from({ length: 50 }, (_, i) => ({ project_id: String(i + 1), name: `Other ${i}`, status: 1 })), { has_more: true, next_cursor: 'page-two' })
        : listResponse([{ project_id: 'existing', name: 'Alpha', status: 1 }], { has_more: false })
    },
  })
  assert.equal((await client.resolveProjectByName('Alpha', new AbortController().signal)).projectId, 'existing')
  assert.deepEqual(commands, [4605, 4605])
  assert.deepEqual(cursors, [undefined, 'page-two'])
})

test('creates a missing project only after the last page', async () => {
  const commands: number[] = []
  const cursors: unknown[] = []
  const client = new DoubaoClient({
    session, bridge: false, desktopIdentity: false,
    requestForTests: async (_input, init) => {
      const body = JSON.parse(String(init?.body))
      commands.push(body.cmd)
      if (body.cmd === 4600) return Response.json({ status_code: 0, downlink_body: { create_project_downlink_body: { project: { project_id: 'new', name: 'Alpha' } } } })
      const cursor = body.uplink_body.list_projects_uplink_body.cursor
      cursors.push(cursor)
      return cursor === undefined ? listResponse([], { has_more: 1, next_cursor: 50 }) : listResponse([], { has_more: 0 })
    },
  })
  assert.equal((await client.resolveProjectByName('Alpha', new AbortController().signal)).projectId, 'new')
  assert.deepEqual(commands, [4605, 4605, 4600])
  assert.deepEqual(cursors, [undefined, 50])
})

test.each([
  { downlink_body: {} },
  { downlink_body: { list_projects_downlink_body: { projects: 'invalid' } } },
  { downlink_body: { list_projects_downlink_body: { projects: [], has_more: true } } },
  { downlink_body: { list_projects_downlink_body: { projects: [], has_more: true, next_cursor: '' } } },
  { downlink_body: { list_projects_downlink_body: { projects: [], has_more: 'unknown' } } },
])('does not create when project enumeration is incomplete: %j', async payload => {
  const commands: number[] = []
  const client = new DoubaoClient({
    session, bridge: false, desktopIdentity: false,
    requestForTests: async (_input, init) => { commands.push(JSON.parse(String(init?.body)).cmd); return Response.json({ status_code: 0, ...payload }) },
  })
  await assert.rejects(client.resolveProjectByName('Alpha', new AbortController().signal), { code: 'PROJECT_INVALID_RESPONSE' })
  assert.deepEqual(commands, [4605])
})

test('rejects repeated pagination cursors without creating or looping', async () => {
  const commands: number[] = []
  const client = new DoubaoClient({
    session, bridge: false, desktopIdentity: false,
    requestForTests: async (_input, init) => { commands.push(JSON.parse(String(init?.body)).cmd); return listResponse([], { has_more: true, next_cursor: 'same-page' }) },
  })
  await assert.rejects(client.resolveProjectByName('Alpha', new AbortController().signal), { code: 'PROJECT_INVALID_RESPONSE' })
  assert.deepEqual(commands, [4605, 4605])
})

test.each(['list', 'create', 'resolve'] as const)('an already cancelled %s operation sends no project command', async action => {
  let calls = 0
  const client = new DoubaoClient({ session, bridge: false, desktopIdentity: false, requestForTests: async () => { calls++; return listResponse([]) } })
  const reason = new DOMException('Caller stopped', 'AbortError')
  const signal = AbortSignal.abort(reason)
  const operation = action === 'list' ? client.listProjects(signal) : action === 'create' ? client.createProject('Alpha', signal) : client.resolveProjectByName('Alpha', signal)
  await assert.rejects(operation, error => error === reason)
  assert.equal(calls, 0)
})

test.each(['list', 'create', 'resolve'] as const)('cancellation reaches the active %s transport and preserves the caller reason', async action => {
  const controller = new AbortController()
  const reason = new DOMException('Caller stopped', 'AbortError')
  let transportSignal: AbortSignal | undefined
  const client = new DoubaoClient({
    session, bridge: false, desktopIdentity: false,
    requestForTests: async (_input, init) => {
      transportSignal = init?.signal as AbortSignal
      return new Promise<Response>((_resolve, reject) => transportSignal!.addEventListener('abort', () => reject(transportSignal!.reason), { once: true }))
    },
  })
  const operation = action === 'list' ? client.listProjects(controller.signal) : action === 'create' ? client.createProject('Alpha', controller.signal) : client.resolveProjectByName('Alpha', controller.signal)
  const rejected = assert.rejects(operation, error => error === reason)
  controller.abort(reason)
  await rejected
  assert.equal(transportSignal?.aborted, true)
})

test('cancellation while reading the list body never dispatches a create command', async () => {
  const controller = new AbortController()
  const reason = new DOMException('Caller stopped', 'AbortError')
  const commands: number[] = []
  let bodyCancelled = false
  const client = new DoubaoClient({
    session, bridge: false, desktopIdentity: false,
    requestForTests: async (_input, init) => {
      commands.push(JSON.parse(String(init?.body)).cmd)
      return new Response(new ReadableStream({ cancel() { bodyCancelled = true } }))
    },
  })
  const rejected = assert.rejects(client.resolveProjectByName('Alpha', controller.signal), error => error === reason)
  await Promise.resolve()
  controller.abort(reason)
  await rejected
  assert.deepEqual(commands, [4605])
  assert.equal(bodyCancelled, true)
})

test('cancellation after enumeration still prevents a create command', async () => {
  const controller = new AbortController()
  const reason = new DOMException('Caller stopped', 'AbortError')
  let calls = 0
  const client = new DoubaoClient({ session, bridge: false, desktopIdentity: false, requestForTests: async () => { calls++; return listResponse([]) } })
  client.listProjects = async () => { controller.abort(reason); return [] }
  await assert.rejects(client.resolveProjectByName('Alpha', controller.signal), error => error === reason)
  assert.equal(calls, 0)
})

test('one eight-second deadline covers all project pages', async () => {
  vi.useFakeTimers()
  try {
    const commands: number[] = []
    const client = new DoubaoClient({
      session, bridge: false, desktopIdentity: false,
      requestForTests: async (_input, init) => {
        commands.push(JSON.parse(String(init?.body)).cmd)
        const signal = init?.signal as AbortSignal
        return new Promise<Response>((resolve, reject) => {
          const timer = setTimeout(() => resolve(listResponse([], { has_more: true, next_cursor: String(commands.length) })), 6_000)
          signal.addEventListener('abort', () => { clearTimeout(timer); reject(signal.reason) }, { once: true })
        })
      },
    })
    const rejected = assert.rejects(client.resolveProjectByName('Alpha', new AbortController().signal), { code: 'PROJECT_TIMEOUT', status: 504 })
    await vi.advanceTimersByTimeAsync(8_000)
    await rejected
    assert.deepEqual(commands, [4605, 4605])
  } finally { vi.useRealTimers() }
})

test('a stalled project response body shares the project timeout', async () => {
  vi.useFakeTimers()
  try {
    let bodyCancelled = false
    const client = new DoubaoClient({
      session, bridge: false, desktopIdentity: false,
      requestForTests: async () => new Response(new ReadableStream({ cancel() { bodyCancelled = true } })),
    })
    const rejected = assert.rejects(client.resolveProjectByName('Alpha', new AbortController().signal), { code: 'PROJECT_TIMEOUT', status: 504 })
    await vi.advanceTimersByTimeAsync(8_000)
    await rejected
    assert.equal(bodyCancelled, true)
  } finally { vi.useRealTimers() }
})

test('project creation uses the time remaining after enumeration', async () => {
  vi.useFakeTimers()
  try {
    const commands: number[] = []
    const client = new DoubaoClient({
      session, bridge: false, desktopIdentity: false,
      requestForTests: async (_input, init) => {
        const cmd = JSON.parse(String(init?.body)).cmd
        commands.push(cmd)
        if (cmd === 4605) { await new Promise(resolve => setTimeout(resolve, 6_000)); return listResponse([]) }
        return new Response(new ReadableStream())
      },
    })
    const rejected = assert.rejects(client.resolveProjectByName('Alpha', new AbortController().signal), { code: 'PROJECT_TIMEOUT', status: 504 })
    await vi.advanceTimersByTimeAsync(8_000)
    await rejected
    assert.deepEqual(commands, [4605, 4600])
  } finally { vi.useRealTimers() }
})
