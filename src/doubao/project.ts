/** Project list/create command payloads used by the `/im/project/*` endpoints. */
export interface DoubaoProjectSummary {
  projectId: string
  name: string
  conversationCount: number
}

export interface DoubaoProjectPage {
  projects: DoubaoProjectSummary[]
  nextCursor?: string | number
}

function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

function projectId(value: unknown): string | undefined {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return String(value)
  if (typeof value === 'string' && value.trim() && !/[\u0000-\u001f]/.test(value)) return value.trim()
  return undefined
}

export function parseProjectList(payload: unknown): DoubaoProjectSummary[] {
  // Display-only callers can still show the usable parts of a partial list.
  return readProjectPage(payload, false).projects
}

export function parseProjectPage(payload: unknown): DoubaoProjectPage {
  // Resolution may create a project, so an incomplete list cannot serve as
  // evidence that no matching project exists.
  return readProjectPage(payload, true)
}

function readProjectPage(payload: unknown, strict: boolean): DoubaoProjectPage {
  const body = object(object(payload)?.downlink_body)
  const downlink = object(body?.list_projects_downlink_body)
  if (!downlink || !Array.isArray(downlink.projects)) throw new Error('豆包项目列表响应格式无效。')
  const hasMore = downlink.has_more
  if (hasMore !== undefined && ![true, false, 0, 1, '0', '1'].includes(hasMore as boolean | number | string)) throw new Error('豆包项目分页状态无效。')
  const more = hasMore === true || hasMore === 1 || hasMore === '1'
  const cursor = downlink.next_cursor
  if (more && !((typeof cursor === 'string' && cursor.trim()) || (typeof cursor === 'number' && Number.isSafeInteger(cursor) && cursor >= 0))) throw new Error('豆包项目分页缺少有效游标。')
  const projects = downlink.projects.flatMap((row): DoubaoProjectSummary[] => {
    const value = object(row)
    // Deleted projects can linger briefly in the list with status 0.
    const status = value?.status
    if (status === 0 || status === '0') return []
    const active = status === undefined || status === 1 || status === '1'
    const id = projectId(value?.project_id)
    const name = typeof value?.name === 'string' ? value.name : ''
    if (strict && (!active || !id || !name.trim() || /[\u0000-\u001f]/.test(name))) throw new Error('豆包项目列表含有无法识别的项目。')
    if (!active || !id) return []
    const raw = value?.conversation_count
    const count = typeof raw === 'string' && /^\d+$/.test(raw) ? Number(raw) : raw
    const conversationCount = typeof count === 'number' && Number.isSafeInteger(count) && count >= 0 ? count : 0
    return [{ projectId: id, name: strict ? name.trim() : name, conversationCount }]
  })
  return { projects, ...(more ? { nextCursor: cursor as string | number } : {}) }
}

export function parseCreatedProject(payload: unknown): DoubaoProjectSummary {
  const body = object(object(payload)?.downlink_body)
  const downlink = object(body?.create_project_downlink_body)
  const project = object(downlink?.project)
  const id = projectId(project?.project_id)
  if (!id || !project) {
    throw new Error('豆包创建了项目但没有返回 project_id。')
  }
  return {
    projectId: id,
    name: typeof project.name === 'string' ? project.name : '',
    conversationCount: 0,
  }
}
