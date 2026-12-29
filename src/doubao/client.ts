/**
 * Native Doubao work-account transport. Protocol adapted from dsh-connect-doubao.
 * Copyright (c) 2026 Wahwayhale. MIT; see THIRD_PARTY_NOTICES.md.
 * Does not read browser databases or run any model-supplied program locally.
 */
import { randomUUID } from 'node:crypto'
import { appendFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { crc32, deflateSync } from 'node:zlib'
import { dirname, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { parseUserId } from '../identity.js'
import { readBoundedResponse } from '../response.js'
import type { WorkConversation } from '../conversations.js'
import { conversationMetadata } from './conversation-meta.js'
import { classifyDoubaoRisk } from './risk.js'
import { getAccountScheduler, RequestCooldownError, RequestSessionChangedError, type RequestSchedulerControl } from './request-scheduler.js'
import type { DoubaoSessionSecret, ModelConfig, QuotaSummary, SessionIdentity } from '../types.js'
import { blockState, buildWorkBody, collectImages, collectText, DAILY_CHECKIN_GROUP, DEFAULT_BOT_ID, DOUBAO_ORIGIN, DoubaoFrameParser, FrameSizeError, number, parseCheckinResult, parseDailyCheckin, parseModels, parseQuota, PATHS, record, string, type CheckinResult, type DailyCheckinTask, type DoubaoFrame, type DoubaoImage, type WorkRequestMode } from './protocol.js'
import { taskWorkspaceOperationsToDshCalls, type EmulatedToolCall, type InboundTool } from './tools.js'
import { findDesktopIdentity, type DesktopIdentity } from './desktop-identity.js'
import { BRIDGE_ACCOUNT_MISMATCH_MESSAGE, BridgeBufferOverflowError, BridgeIdentityError, BridgeStartupError, BridgeTimeoutError, DEFAULT_BRIDGE_CONFIRM_TIMEOUT_MS, DEFAULT_BRIDGE_PORT, describeBridgeState, diagnoseBridge, liveBridge, type BridgeDiagnosis, type BridgeTransport } from './bridge.js'
import { ImageInputError, uploadWorkImages, validateWorkImages, type WorkInputImage } from './image-input.js'
import { parseCreatedProject, parseProjectPage, type DoubaoProjectSummary } from './project.js'
import { DEFAULT_WORK_TIMEOUTS, isWorkTimeouts, watchWorkResponse, type WorkDeadline, type WorkTimeouts } from './work-timeouts.js'
import type { WaitForUser, WorkNotice } from '../work-confirmations.js'
export type { WorkInputImage } from './image-input.js'

export class DoubaoError extends Error {
  retryAfterMs?: number
  constructor(message: string, public readonly code: string, public readonly status?: number, public readonly upstreamCode?: number, public readonly local = false) {
    super(message); this.name = 'DoubaoError'
  }
}
/**
 * `BRIDGE_UNAVAILABLE` with the cause that produced it.
 *
 * A plain code is all the public error table needs, and that is exactly the
 * problem: "the bridge is unavailable" covers four different machine states with
 * four different fixes, and the table flattened all of them into one sentence.
 * This subclass carries the diagnosis so the same message the user sees says
 * which state they are in — see `describeBridgeState`.
 */
export class BridgeUnavailableError extends DoubaoError {
  constructor(readonly bridgeState: BridgeDiagnosis | undefined) {
    super(
      bridgeState === undefined
        ? '豆包签名桥不可用，请先打开启用调试端口的官方客户端。本轮未发送直连请求。'
        : `豆包签名桥不可用：${describeBridgeState(bridgeState)}本轮未发送直连请求。`,
      'BRIDGE_UNAVAILABLE', 503, undefined, true,
    )
  }
}
export class WorkCooldownError extends DoubaoError {
  constructor(retryAfterMs: number) {
    const delay = Number.isFinite(retryAfterMs) ? Math.max(0, Math.min(120000, Math.ceil(retryAfterMs))) : 120000
    super(delay ? `该账号请求正在冷却，请至少等待 ${Math.ceil(delay / 1000)} 秒后再手动尝试；本轮未发送或重放模型请求。`
      : '该请求在等待期间遇到账号冷却，已取消。请手动重试。', 'REQUEST_COOLDOWN', 429, undefined, true)
    this.retryAfterMs = delay
  }
}
/** Reference endpoint measurement; classify only after an actual request rejection.
 * https://github.com/Wahwayhale/dsh-connect-doubao/blob/0b009753d961d0dc86976ed1d060cf32e3797337/src/doubao-shim.ts#L641-L672
 */
export const DOUBAO_PROMPT_MAX_BYTES = 262_144
const INVALID_PARAM_CODE = 710020202
interface WorkRequestDiagnostics { promptBytes: number; toolCount: number }
type WorkRequestDetails = WorkRequestDiagnostics & Pick<DoubaoError, 'status' | 'upstreamCode'>
const diagnosticCount = (value: number): number => Number.isSafeInteger(value) && value >= 0 ? value : 0
const oversizedWorkRequest = (error: WorkRequestDetails): boolean => error.status === 413 || (error.upstreamCode === INVALID_PARAM_CODE && diagnosticCount(error.promptBytes) > DOUBAO_PROMPT_MAX_BYTES)
function workRequestMessage(error: WorkRequestDetails): string {
  const reason = error.upstreamCode === INVALID_PARAM_CODE ? '上游错误码 710020202' : 'HTTP 413'
  const diagnostics = `提示词 ${diagnosticCount(error.promptBytes)} 字节，声明工具 ${diagnosticCount(error.toolCount)} 个。`
  return oversizedWorkRequest(error)
    ? `豆包拒绝了过大的请求内容（${reason}）：${diagnostics}请先用 /compact 压缩会话或新开会话后重试；单条消息过长时请缩短内容。`
    : `豆包拒绝了本轮请求参数（${reason}）：${diagnostics}可先用 /compact 压缩会话或新开会话排查；若短会话仍失败，请同步模型目录并反馈诊断。`
}
/** Fixed work-request diagnostics; upstream text and prompt content are never retained. */
export class WorkRequestError extends DoubaoError {
  readonly promptBytes: number
  readonly toolCount: number
  constructor(error: DoubaoError, diagnostics: WorkRequestDiagnostics) {
    const details = { status: error.status, upstreamCode: error.upstreamCode, promptBytes: diagnosticCount(diagnostics.promptBytes), toolCount: diagnosticCount(diagnostics.toolCount) }
    const oversized = oversizedWorkRequest(details)
    super(workRequestMessage(details), oversized ? 'CONTEXT_WINDOW_EXCEEDED' : 'INVALID_REQUEST', oversized ? 413 : 400, error.upstreamCode)
    this.name = 'WorkRequestError'; this.promptBytes = details.promptBytes; this.toolCount = details.toolCount
  }
}
/** Re-render from numeric fields so an overwritten Error.message cannot enter activity logs. */
export function formatWorkRequestError(error: WorkRequestError): string { return workRequestMessage(error) }
export type WorkRequestKind = 'model-test' | 'harness' | 'compaction' | 'direct'
export interface WorkRequestShape {
  kind: WorkRequestKind
  requestMode?: WorkRequestMode
  promptBytes: number
  toolCount: number
  effort: string
  continued: boolean
  clearContext: boolean
  riskSource: 'upstream' | 'local-block'
  contentType?: string
  frameEvents?: readonly string[]
}
const WORK_FRAME_EVENTS = new Set(['SSE_ACK', 'SSE_REPLY_END', 'STREAM_ERROR', 'FULL_MSG_NOTIFY', 'STREAM_MSG_NOTIFY', 'STREAM_CHUNK', 'CHUNK_DELTA', 'FETCH_STREAM', 'ASYNC_CHUNK_SNAPSHOT'])
/**
 * Doubao hands a long-running reply off to one or more async task streams. The
 * main reply ends while the organizer and its sub-agents keep working, and their
 * output only exists on `/chat/async/chunk_stream`.
 */
interface AsyncTaskHandoff {
  taskId: string
  appendScene: number
  seq: number
  completed: boolean
  /** 0 = the main agent's own async continuation; deeper = delegated sub-agents. */
  depth: number
  error?: string
}
const MAX_ASYNC_TASKS = 100
/** Visible progress text for the task cards Doubao shows as collapsible panels. */
function taskStatusText(block: Record<string, unknown>): string | undefined {
  const content = record(block.content)
  if (block.block_type === 10090) {
    const task = record(content?.complex_task_block)
    const name = string(record(task?.header)?.name) ?? string(task?.title)
    if (!name) return undefined
    const summary = string(record(task?.header)?.summary)
    return `子智能体「${name}」${summary ?? '正在工作'}`
  }
  if (block.block_type === 10024) {
    const tool = record(content?.generic_tool_block)
    return string(record(tool?.header)?.summary) ?? string(tool?.summary)
  }
  if (block.block_type === 10025) {
    const search = record(content?.search_query_result_block)
    const queries = Array.isArray(search?.queries) ? search.queries.filter((query): query is string => typeof query === 'string' && Boolean(query)).slice(0, 3) : []
    if (queries.length) return `正在搜索：${queries.join('；')}`
    return string(record(search?.header)?.summary)
  }
  if (block.block_type === 10019) {
    const file = record(content?.file_operation_block)
    return string(record(file?.header)?.summary)
  }
  return undefined
}
/** Older frames carry `content_block`; newer app builds also emit `content_blocks_v2`. */
function contentBlocks(content: unknown): unknown {
  const value = record(content)
  const newer = value?.content_blocks_v2
  // During a carrier migration both keys can be present. Prefer a populated
  // new carrier instead of letting a stale legacy array hide it.
  if (Array.isArray(newer) && newer.length) return newer
  return value?.content_block ?? newer
}
/**
 * STREAM_CHUNK carries blocks under `patch_op[].patch_value`. Read one carrier
 * per patch value here so a legacy/new pair is not collected twice.
 */
function chunkContent(payload: unknown): unknown {
  const value = record(payload)
  if (!Array.isArray(value?.patch_op)) return contentBlocks(payload) ?? payload
  const blocks: unknown[] = []
  for (const operation of value.patch_op) {
    const patch = record(record(operation)?.patch_value)
    if (!patch) { blocks.push(operation); continue }
    const selected = contentBlocks(patch)
    if (selected === undefined) blocks.push(patch)
    else if (Array.isArray(selected)) blocks.push(...selected)
    else blocks.push(selected)
  }
  return blocks
}
const JSON_CONTENT_TYPE = /^application\/(?:[a-z0-9.+-]*\+)?json\s*(?:;|$)/i
/**
 * Two interaction cards stop a Doubao Work turn without ever sending the final
 * reply frame: an approval the app wants the user to grant, and a clarifying
 * question the cloud agent waits on. Neither can be answered by clicking a
 * Harness tool. An active composer can pause for official-client handling.
 * Other consumers get an actionable error or a clarification instead of idling
 * into a timeout. Cards are recognized by their content keys, since the same
 * card has shipped under more than one block_type (10070 / 10082); the fixed
 * block labels below are the app's own enum, still to be captured on this SSE
 * carrier. Only top-level blocks of a chosen carrier are inspected; block-shaped
 * objects in ordinary content (e.g. tool payloads) and plain text are not
 * evidence. Only explicit, bounded card fields count as evidence.
 */
const USER_CONFIRMATION_BLOCKS: Readonly<Record<number, string>> = { 10041: '请求确认操作', 10066: '申请权限' }
/** The app's ask-human, local-app and authorization quick replies; other scenes are suggestions. */
const APPROVAL_QUICK_REPLY_SCENES: ReadonlySet<number> = new Set([2, 7, 8, 9, 10, 12])
const MAX_CLARIFY_QUESTIONS = 5
const MAX_CLARIFY_TITLE = 500
/** Question options are the app's own labels; keep them short and few. */
const MAX_CLARIFY_OPTIONS = 4
const MAX_CLARIFY_OPTION = 200
/** Bound the relayed body so a long questionnaire cannot flood the host context. */
const MAX_CLARIFY_BODY = 3_600
interface ClarifyQuestion {
  title: string
  options: string[]
}
interface WorkInteraction {
  /** Output blocks sharing this frame with a card. Never replay the card as model text. */
  output: unknown
  /** A card the user must answer in the official client. */
  confirmations?: Array<WorkNotice & { blockId?: string }>
  /** An interaction_ask_block currently waiting for the user's answer. */
  ask: boolean
  questions: ClarifyQuestion[]
}
function clarifyLabel(value: unknown, max: number): string | undefined {
  const title = string(value)?.replace(/[\u0000-\u001f\u007f-\u009f]/g, '').trim()
  return title ? title.slice(0, max) : undefined
}
function clarifyOptions(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  const options: string[] = []
  for (const raw of value) {
    if (options.length >= MAX_CLARIFY_OPTIONS) break
    const label = clarifyLabel(record(raw)?.label, MAX_CLARIFY_OPTION)
    if (label && !options.includes(label)) options.push(label)
  }
  return options
}
/** Slice without splitting a UTF-16 surrogate pair. */
function clipText(value: string, max: number): string {
  if (value.length <= max) return value
  const end = max > 0 && /[\uD800-\uDBFF]/.test(value[max - 1] ?? '') ? max - 1 : max
  return value.slice(0, end)
}
function inspectInteractionBlock(node: unknown, found: WorkInteraction): boolean {
  const item = record(node)
  if (!item) return false
  const blockType = item.block_type
  const content = record(item.content)
  const ask = record(content?.interaction_ask_block)
  if (ask && number(ask.status) === 1 && number(ask.quick_reply_scene) !== 11) {
    found.ask = true
    if (Array.isArray(ask.questions)) for (const question of ask.questions) {
      if (found.questions.length >= MAX_CLARIFY_QUESTIONS) break
      const questionItem = record(question)
      const title = clarifyLabel(questionItem?.title, MAX_CLARIFY_TITLE)
      if (title && !found.questions.some(found => found.title === title)) {
        found.questions.push({ title, options: clarifyOptions(questionItem?.options) })
      }
    }
  }
  const quick = record(content?.quick_reply_block)
  const label = typeof blockType === 'number' && Object.hasOwn(USER_CONFIRMATION_BLOCKS, blockType) ? USER_CONFIRMATION_BLOCKS[blockType]
    : quick && number(quick.status) === 1 && APPROVAL_QUICK_REPLY_SCENES.has(number(quick.scene) ?? -1) ? '确认操作或授权' : undefined
  if (label) {
    const context = record(quick?.decision_context)
    const clean = (value: unknown, size: number) => clarifyLabel(value, size)?.replace(/[\u202a-\u202e\u2066-\u2069]/g, '')
    const notices = found.confirmations ??= []
    if (notices.length >= 32) throw userConfirmationError(label)
    notices.push({ label, blockId: string(item.block_id), title: clean(context?.title, 320), environment: clean(record(context?.environment)?.title, 64) })
    return true
  }
  return false
}
function workInteraction(node: unknown): WorkInteraction {
  const found: WorkInteraction = { ask: false, questions: [], output: node }
  if (Array.isArray(node)) found.output = node.filter(block => !inspectInteractionBlock(block, found))
  else if (inspectInteractionBlock(node, found)) found.output = []
  return found
}
/** Upstream text never reaches this message; only the fixed label above does. */
function userConfirmationError(label: string): DoubaoError {
  return new DoubaoError(
    `豆包这一轮在等你处理「${label}」。请到豆包客户端的对应会话完成确认，然后回到 Harness 重新发起；插件不会替你点确认，这一轮也不会继续空等。`,
    'USER_CONFIRMATION_REQUIRED', 409,
  )
}
/** The questions and their short option labels are quoted verbatim (bounded). */
function clarifyText(questions: readonly ClarifyQuestion[]): string {
  if (!questions.length) return '豆包在等你补充信息，但没有返回可显示的问题正文。请到豆包客户端的对应会话查看，然后回到 Harness 回复或重新发起。'
  const lines = questions.map((question, index) => `${index + 1}. ${question.title}`
    + (question.options.length ? `\n   可选：${question.options.join(' / ')}` : ''))
  let body = lines.join('\n')
  if (body.length > MAX_CLARIFY_BODY) {
    const clipped = clipText(body, MAX_CLARIFY_BODY)
    const lastLine = clipped.lastIndexOf('\n')
    body = (lastLine > 0 ? clipped.slice(0, lastLine) : clipped) + '\n…'
  }
  return `豆包在等你补充信息：\n\n${body}\n\n请在 Harness 里直接回复（有选项时回复选项文字，也可以补充说明），把补充信息发到同一条豆包会话；如果这条会话仍停在豆包客户端等待交互，请到豆包客户端回答。`
}
const diagnosticEvent = (event?: string): string => event && WORK_FRAME_EVENTS.has(event) ? event : event ? 'other' : 'message'
function diagnosticContentType(value?: string | null): string {
  const mime = value?.split(';', 1)[0].trim().toLowerCase()
  return ['text/event-stream', 'application/json', 'text/plain', 'text/html'].includes(mime ?? '') ? mime! : mime === 'missing' || !value ? 'missing' : 'other'
}
const WORK_REQUEST_KIND_LABELS: Record<WorkRequestKind, string> = {
  'model-test': '模型测试', harness: 'Harness 生成', compaction: '上下文压缩', direct: '工作请求',
}
export class WorkRiskDiagnosticError extends DoubaoError {
  readonly diagnostics: Readonly<WorkRequestShape>
  constructor(error: DoubaoError, diagnostics: WorkRequestShape) {
    super(error.message, error.code, error.status, error.upstreamCode, error.local)
    this.retryAfterMs = error.retryAfterMs
    this.name = 'WorkRiskDiagnosticError'
    this.diagnostics = Object.freeze({ ...diagnostics,
      ...(diagnostics.contentType === undefined ? {} : { contentType: diagnosticContentType(diagnostics.contentType) }),
      ...(diagnostics.frameEvents === undefined ? {} : { frameEvents: Object.freeze(diagnostics.frameEvents.slice(0, 16).map(event => event === 'message' ? 'message' : diagnosticEvent(event))) }),
    })
  }
}
/** Shape-only comparison data; never includes prompt text, cookies, device IDs, or request URLs. */
export function formatWorkRiskDiagnostics(error: WorkRiskDiagnosticError): string {
  const value = error.diagnostics
  const effort = /^[a-z0-9._-]{1,32}$/i.test(value.effort) ? value.effort : '其他'
  const response = value.contentType === undefined ? '' : `；响应类型 ${diagnosticContentType(value.contentType)}；帧事件 ${(value.frameEvents ?? []).slice(0, 16).map(event => event === 'message' ? 'message' : diagnosticEvent(event)).join(' → ') || '无'}`
  return `请求形态：${WORK_REQUEST_KIND_LABELS[value.kind]}；提示词 ${diagnosticCount(value.promptBytes)} 字节；声明工具 ${diagnosticCount(value.toolCount)} 个；推理档位 ${effort}；会话 ${value.continued ? '续接' : '新建'}；清空上下文 ${value.clearContext ? '是' : '否'}；风控来源 ${value.riskSource === 'upstream' ? '豆包响应' : '本地阻断'}；协议 ${value.requestMode === 'chat' ? '普通对话' : '本地任务'}${response}`
}
export type WorkStreamPhase = 'preparing' | 'request' | 'first-response' | 'response' | 'draining' | 'sub-agent' | 'handoff'
export interface WorkStreamDiagnostics { receivedBytes: number; frameCount: number; recognizedFrames: number; ackPolls: number; nativeCommands: number }
const WORK_PHASE_LABELS = { preparing: '准备请求时，尚未发送聊天请求', request: '连接豆包服务时', 'first-response': '等待首段响应时', response: '响应尚未结束', draining: '等待任务收尾时', 'sub-agent': '等待子智能体任务时', handoff: '本地命令交接未完成' } as const
type WorkTimeoutKind = WorkDeadline | 'transport'
function timeoutMessage(phase: WorkStreamPhase, diagnostics: WorkStreamDiagnostics, kind: WorkTimeoutKind, limitMs: number): string {
  const label = Object.hasOwn(WORK_PHASE_LABELS, phase) ? WORK_PHASE_LABELS[phase] : WORK_PHASE_LABELS.request
  const ms = diagnosticCount(limitMs)
  const duration = ms >= 60000 && ms % 60000 === 0 ? `${ms / 60000} 分钟` : `${ms / 1000} 秒`
  const reason = kind === 'first-response' ? `${duration}内未收到首段内容`
    : kind === 'idle' ? `连续 ${duration}没有新内容`
    : kind === 'total' ? `达到单次请求 ${duration}的总时限` : '传输超时'
  return `豆包工作请求超时（${label}，${reason}）。已接收 ${diagnosticCount(diagnostics.receivedBytes)} 字节、${diagnosticCount(diagnostics.frameCount)} 帧，可识别 ${diagnosticCount(diagnostics.recognizedFrames)} 帧；ACK 轮询 ${diagnosticCount(diagnostics.ackPolls)} 次，本地命令 ${diagnosticCount(diagnostics.nativeCommands)} 次。请稍后重新发起。`
}
/** Numeric, fixed-schema diagnostics distinguish a silent stream from unhandled frames. */
export class WorkTimeoutError extends DoubaoError {
  readonly diagnostics: Readonly<WorkStreamDiagnostics>
  constructor(readonly phase: WorkStreamPhase, diagnostics: WorkStreamDiagnostics, readonly timeoutKind: WorkTimeoutKind = 'transport', readonly limitMs = 0) {
    const safe = { receivedBytes: diagnosticCount(diagnostics.receivedBytes), frameCount: diagnosticCount(diagnostics.frameCount), recognizedFrames: diagnosticCount(diagnostics.recognizedFrames), ackPolls: diagnosticCount(diagnostics.ackPolls), nativeCommands: diagnosticCount(diagnostics.nativeCommands) }
    super(timeoutMessage(phase, safe, timeoutKind, limitMs), 'TIMEOUT', 504)
    this.name = 'WorkTimeoutError'; this.diagnostics = Object.freeze(safe)
  }
}
export function formatWorkTimeoutError(error: WorkTimeoutError): string { return timeoutMessage(error.phase, error.diagnostics, error.timeoutKind, error.limitMs) }
export type CheckinPhase = 'activity' | 'claim' | 'verification'
/** Fixed request context only; never include request URLs or upstream response text. */
export class CheckinRequestError extends DoubaoError {
  constructor(error: DoubaoError, public readonly phase: CheckinPhase, public readonly httpStatus?: number) {
    super(error.message, error.code, error.status, error.upstreamCode, error.local); this.name = 'CheckinRequestError'
    this.retryAfterMs = error.retryAfterMs
  }
}
export interface WorkChatOptions {
  model: ModelConfig
  images?: readonly WorkInputImage[]
  /** Ordinary chat has no local runtime; task requests retain native tool handshakes. */
  requestMode?: WorkRequestMode
  reasoningEffort?: string
  requestKind?: WorkRequestKind
  conversation?: WorkConversation
  clearContext?: boolean
  /** Applied only when creating a work conversation. */
  project?: { projectId: string; projectName?: string }
  skill?: 'imageGen'
  /** Task command mapping; in chat mode these describe the adapter's text tools for diagnostics only. */
  declaredTools?: readonly InboundTool[]
  signal?: AbortSignal
  /** Internal replay barrier: upstream accepted the task or began a local command. */
  onProgress?: () => void
  waitForUser?: WaitForUser
}
export type ModelTestCapability = 'text' | 'image-input' | 'reasoning' | 'image-generation'
export interface ModelTestResult {
  capability: ModelTestCapability
  latencyMs: number
  reasoningVisible?: boolean
  images?: Array<{ url: string; width?: number; height?: number }>
}

function redSamplePng(): Uint8Array {
  const chunk = (name: string, data: Uint8Array): Buffer => {
    const type = Buffer.from(name), result = Buffer.alloc(12 + data.byteLength)
    result.writeUInt32BE(data.byteLength, 0); type.copy(result, 4); Buffer.from(data).copy(result, 8)
    result.writeUInt32BE(crc32(result.subarray(4, 8 + data.byteLength)), 8 + data.byteLength)
    return result
  }
  const width = 32, height = 32, pixels = Buffer.alloc(height * (1 + width * 3))
  for (let row = 0; row < height; row++) {
    const start = row * (1 + width * 3)
    pixels[start] = 0
    for (let column = 0; column < width; column++) {
      const pixel = start + 1 + column * 3
      pixels[pixel] = 0xf0; pixels[pixel + 1] = 0x10; pixels[pixel + 2] = 0x10
    }
  }
  const header = Buffer.alloc(13)
  header.writeUInt32BE(width, 0); header.writeUInt32BE(height, 4); header[8] = 8; header[9] = 2
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', header), chunk('IDAT', deflateSync(pixels)), chunk('IEND', Buffer.alloc(0))])
}

export function modelTestImages(images: readonly DoubaoImage[] = []): DoubaoImage[] {
  const previews: DoubaoImage[] = []
  for (const image of images) {
    if (typeof image?.url !== 'string' || image.url.length > 8192 || previews.some(item => item.url === image.url)) continue
    let url: URL
    try { url = new URL(image.url) } catch { continue }
    if (url.protocol !== 'https:' || url.port || url.username || url.password || url.pathname === '/') continue
    if (!/(?:^|\.)(?:byteimg\.com|bytedance\.com|bytedancevod\.com|bytecdn\.cn|volces\.com|doubao\.com)$/.test(url.hostname)) continue
    const { width, height } = image
    previews.push({ url: image.url,
      ...(width && Number.isSafeInteger(width) && width > 0 ? { width } : {}),
      ...(height && Number.isSafeInteger(height) && height > 0 ? { height } : {}),
    })
    if (previews.length === 4) break
  }
  return previews
}
export interface WorkStreamEvent {
  text?: string
  reasoning?: string
  conversationId?: string
  conversation?: WorkConversation
  toolCalls?: EmulatedToolCall[]
  /** Current image results, including upgraded URLs for previously seen tasks. */
  images?: DoubaoImage[]
  /** The remote command was acknowledged as handed off, not reported executed. */
  handoff?: boolean
  done?: boolean
}
export type WorkGenerationOutcome = 'completed' | 'rejected' | 'cancelled' | 'uncertain'
export interface WorkGenerationLifecycle {
  /** Persist synchronously before handing the generation to its transport. */
  beforeDispatch(): string
  /** Settle only after stream, responder and independent stop cleanup finish. */
  settled(operationId: string, outcome: WorkGenerationOutcome): void
}
export interface DoubaoClientOptions {
  session: DoubaoSessionSecret
  accountId?: string
  /** Expected signer identity and verified profile for explicit desktop selection. */
  identity?: SessionIdentity
  /** Object-storage uploads only; account APIs always use the signer. */
  fetch?: typeof globalThis.fetch
  /** @internal Explicit offline protocol fixture. Never falls back to the global network. */
  requestForTests?: typeof globalThis.fetch
  /** Explicit millisecond ceiling for callers that provide their own budget. */
  timeoutMs?: number
  /** Resolve once per generation, even when Harness reuses the account client. */
  workTimeouts?: WorkTimeouts | (() => WorkTimeouts)
  random?: () => number
  /** Use the official client's long-lived device fingerprint for signed requests. */
  desktopIdentity?: boolean
  /** Defaults to true. Disabling the signer stops all account requests locally. */
  bridge?: boolean
  /** @deprecated Legacy fallback values are treated as strict; unsigned fallback is removed. */
  bridgePolicy?: 'strict' | 'fallback'
  bridgePort?: number
  /** Restart an already-running desktop client without asking only when explicitly enabled. */
  autoRestartRunning?: boolean
  /** Upper bound for interactive bridge preparation, separate from generation. */
  bridgePrepareTimeoutMs?: number
  /** How long a native restart-confirmation dialog waits for a human answer. */
  bridgeConfirmTimeoutMs?: number
  bridgeTransport?: BridgeTransport
  /** @internal Test seam: explain an unavailable bridge without probing the real machine. */
  bridgeDiagnosis?: (signal?: AbortSignal) => Promise<BridgeDiagnosis | undefined>
  desktopIdentityReader?: () => DesktopIdentity | undefined
  generationLifecycle?: WorkGenerationLifecycle
}
interface ClientOptions extends DoubaoClientOptions {}
interface Lifecycle { signal: AbortSignal; timeout: () => WorkDeadline | undefined; expire: (kind: WorkDeadline) => void; stop: () => void }
interface Handoff { calls: EmulatedToolCall[]; rejected?: string }
const PUBLIC_QUERY = { aid: '497858', device_platform: 'web', web_platform: 'browser', samantha_web: '1' }
const WORK_ACK_DRAIN_MS = 4500
const WORK_CLEANUP_MS = 3000
// Node turns larger setTimeout delays into one millisecond.
const MAX_TIMER_MS = 2_147_483_647

function checkedWorkTimeouts(value: WorkTimeouts): WorkTimeouts {
  if (!isWorkTimeouts(value)) throw new DoubaoError('生成超时设置无效。', 'INVALID_CONFIG', 400)
  return { ...value }
}

/** Keep preflight waits inside the caller lifecycle even if a probe ignores abort. */
async function awaitProbe<T>(signal: AbortSignal, probe: () => Promise<T>): Promise<T> {
  signal.throwIfAborted()
  let abort!: () => void
  try {
    return await new Promise<T>((resolve, reject) => {
      abort = () => reject(signal.reason)
      signal.addEventListener('abort', abort, { once: true })
      probe().then(resolve, reject)
    })
  } finally { signal.removeEventListener('abort', abort) }
}
const BRIDGE_PREPARE_TIMEOUT_MS = 90_000
/** Time left for discovery, quit and relaunch after the confirmation dialog is answered. */
const BRIDGE_CONFIRM_TIMEOUT_GRACE_MS = 60_000
const BRIDGE_PREPARE_TIMEOUT_MESSAGE = '签名桥准备超时。本轮未发送聊天请求。请检查豆包客户端；若客户端正在运行但未开启调试端口，请先保存内容，再完全退出豆包后重试；或在确认框中点击「退出并重启（带调试端口）」。'
/** Empty control polls wait 1–3 seconds; no fixed-frequency retry loop. */
export function workAckPollDelay(random: () => number = Math.random): number {
  const value = random()
  const unit = Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 0.5
  return Math.min(3000, 1000 + Math.floor(unit * 2001))
}

/** Message evidence must identify account credits or account-scoped throttling. */
function accountFailureCode(message?: string): 'QUOTA_EXHAUSTED' | 'ACCOUNT_RATE_LIMITED' | undefined {
  const value = message ?? ''
  if (!value || /可能|是否|并非|不是|maybe|might|possibly|not\s+(?:insufficient|exhausted)|模型|model|上下文|context|token.?limit|繁忙|busy|overload|风控|人机|验证|captcha|risk|challeng|verif|权限|鉴权|permission|forbidden|unauthor|内容审核|涉嫌违反|使用规范|content.{0,12}(?:policy|moderation|refus)/i.test(value)) return undefined
  if (/余额不足|积分不足|额度不足|(?:积分|余额|额度).{0,8}(?:已耗尽|已用尽)|(?:账号|账户|用户|套餐|工作).{0,16}(?:额度|积分|余额).{0,10}(?:不足|耗尽|用尽|超限)|(?:insufficient|exhausted).{0,15}(?:credits?|balance)|(?:account|user|tenant|subscription).{0,24}(?:quota|credits?|balance).{0,12}(?:exceed|exhaust|insufficient)/i.test(value)) return 'QUOTA_EXHAUSTED'
  if (/(?:账号|账户|用户).{0,16}(?:限流|请求频率.{0,8}(?:过高|超限)|并发.{0,8}(?:超限|上限))|(?:account|user|tenant).{0,20}(?:rate.{0,4}limit|throttl)/i.test(value)) return 'ACCOUNT_RATE_LIMITED'
  return undefined
}

export class DoubaoClient {
  private readonly session: DoubaoSessionSecret
  private readonly fetcher: typeof globalThis.fetch
  private readonly timeoutMs: number
  private readonly workTimeouts: WorkTimeouts | (() => WorkTimeouts)
  private readonly random: () => number
  private readonly requestScheduler?: RequestSchedulerControl
  private readonly requestEpoch?: number
  private readonly cookies: Map<string, string>
  private readonly clientEnvId = randomUUID()
  private readonly desktop: DesktopIdentity | undefined
  private readonly identity?: SessionIdentity
  private readonly bridgeEnabled: boolean
  private readonly requestForTests?: typeof globalThis.fetch
  private readonly bridgePort: number
  private readonly autoRestartRunning?: boolean
  private readonly bridgePrepareTimeoutMs: number
  private readonly bridgeConfirmTimeoutMs: number
  private readonly bridgeTransport?: BridgeTransport
  private readonly bridgeDiagnosis?: (signal?: AbortSignal) => Promise<BridgeDiagnosis | undefined>
  /** True only when nothing was injected, so a probe cannot reach the real machine in a test. */
  private readonly canProbeBridge: boolean
  private readonly bridgeChatKeys = new WeakMap<Response, string>()
  private readonly responseCooldowns = new WeakMap<Response, RequestCooldownError>()
  private readonly generationLifecycle?: WorkGenerationLifecycle
  private blocked?: DoubaoError
  private blockedUntil?: number

  constructor(options: ClientOptions) {
    this.session = structuredClone(options.session)
    this.fetcher = options.fetch ?? options.requestForTests ?? globalThis.fetch
    this.requestForTests = options.requestForTests
    this.workTimeouts = typeof options.workTimeouts === 'function' ? options.workTimeouts
      : checkedWorkTimeouts(options.workTimeouts === undefined ? DEFAULT_WORK_TIMEOUTS : options.workTimeouts)
    this.timeoutMs = options.timeoutMs ?? MAX_TIMER_MS
    this.random = options.random ?? Math.random
    this.desktop = options.desktopIdentity ? (options.desktopIdentityReader ?? findDesktopIdentity)() : undefined
    this.identity = options.identity ? structuredClone(options.identity) : undefined
    this.bridgeEnabled = options.bridge !== false
    this.bridgePort = options.bridgePort ?? DEFAULT_BRIDGE_PORT
    this.bridgeDiagnosis = options.bridgeDiagnosis
    // Probing is for the real machine only. An injected transport or an offline
    // fixture means the caller owns the bridge, and a diagnosis that reached a
    // real debug port or a real process table would make those tests depend on
    // the host.
    this.canProbeBridge = options.bridgeDiagnosis !== undefined
      || (options.bridgeTransport === undefined && options.requestForTests === undefined)
    this.autoRestartRunning = options.autoRestartRunning
    this.bridgeConfirmTimeoutMs = options.bridgeConfirmTimeoutMs ?? DEFAULT_BRIDGE_CONFIRM_TIMEOUT_MS
    this.bridgePrepareTimeoutMs = options.bridgePrepareTimeoutMs ?? Math.min(MAX_TIMER_MS, Math.max(BRIDGE_PREPARE_TIMEOUT_MS, this.bridgeConfirmTimeoutMs + BRIDGE_CONFIRM_TIMEOUT_GRACE_MS))
    this.bridgeTransport = this.bridgeEnabled ? options.bridgeTransport ?? liveBridge : undefined
    this.generationLifecycle = options.generationLifecycle ? { ...options.generationLifecycle } : undefined
    if (!this.session.cookie?.trim() || !this.session.userAgent?.trim()) throw new DoubaoError('缺少豆包登录会话，请先完成浏览器登录。', 'MISSING_CREDENTIAL', 401)
    if (/[\r\n]/.test(this.session.cookie + this.session.userAgent + (this.session.secChUa ?? '') + (this.session.referer ?? ''))) throw new DoubaoError('会话请求头格式无效。', 'INVALID_CONFIG', 400)
    if (!Number.isFinite(this.timeoutMs) || this.timeoutMs <= 0 || this.timeoutMs > MAX_TIMER_MS) throw new DoubaoError('超时时间无效。', 'INVALID_CONFIG', 400)
    if (!Number.isFinite(this.bridgeConfirmTimeoutMs) || this.bridgeConfirmTimeoutMs <= 0 || this.bridgeConfirmTimeoutMs > MAX_TIMER_MS) throw new DoubaoError('重启确认超时时间无效。', 'INVALID_CONFIG', 400)
    if (!Number.isFinite(this.bridgePrepareTimeoutMs) || this.bridgePrepareTimeoutMs <= 0 || this.bridgePrepareTimeoutMs > MAX_TIMER_MS) throw new DoubaoError('签名桥准备超时时间无效。', 'INVALID_CONFIG', 400)
    if (this.session.referer && this.session.referer !== 'chrome://doubao-chat/') {
      let referer: URL
      try { referer = new URL(this.session.referer) } catch { throw new DoubaoError('会话来源地址无效。', 'INVALID_CONFIG', 400) }
      if (referer.origin !== DOUBAO_ORIGIN) throw new DoubaoError('会话来源必须为豆包官方页面。', 'INVALID_CONFIG', 400)
    }
    this.cookies = new Map(this.session.cookie.split(';').flatMap(pair => {
      const at = pair.indexOf('=')
      return at <= 0 ? [] : [[pair.slice(0, at).trim(), pair.slice(at + 1).trim()]]
    }))
    if (!this.cookies.get('sessionid')) throw new DoubaoError('登录会话缺少 sessionid，请重新登录。', 'MISSING_CREDENTIAL', 401)
    if (options.accountId) {
      this.requestScheduler = getAccountScheduler(options.accountId)
      this.requestEpoch = this.requestScheduler.epoch
    }
  }

  private assertCurrent(): void {
    try { if (this.requestEpoch !== undefined) this.requestScheduler?.assertCurrent(this.requestEpoch) }
    catch (error) {
      if (error instanceof RequestSessionChangedError) throw new DoubaoError(error.message, 'ACCOUNT_CHANGED', 409, undefined, true)
      throw error
    }
  }

  private lifecycle(parent: AbortSignal | undefined, ceiling: number): Lifecycle {
    const controller = new AbortController()
    let timedOut: WorkDeadline | undefined
    const abort = (): void => controller.abort(parent?.reason)
    if (parent?.aborted) abort(); else parent?.addEventListener('abort', abort, { once: true })
    const unsubscribe = this.requestScheduler?.onBlocked(error => {
      if (error instanceof RequestSessionChangedError) controller.abort(error)
    })
    const expire = (kind: WorkDeadline): void => {
      if (controller.signal.aborted) return
      timedOut = kind
      controller.abort()
    }
    const timer = setTimeout(() => expire('total'), ceiling)
    timer.unref?.()
    return { signal: controller.signal, timeout: () => timedOut, expire, stop: () => { clearTimeout(timer); unsubscribe?.(); parent?.removeEventListener('abort', abort); controller.abort() } }
  }

  private safe(message: string): string {
    let output = message.replaceAll(this.session.cookie, '[REDACTED]')
    for (const value of this.cookies.values()) if (value.length >= 4) output = output.replaceAll(value, '[REDACTED]')
    return output.slice(0, 800)
  }

  private cooldown(error: DoubaoError, cooldown?: RequestCooldownError): DoubaoError {
    this.assertCurrent()
    if (error.status === 429 && !error.local) {
      // HTTP 429 may already have started cooling when the headers arrived.
      // Reading its error body must not extend this client's local deadline.
      if (error.retryAfterMs === undefined) {
        cooldown ??= this.requestScheduler?.backoff()
        error.retryAfterMs = cooldown?.remainingMs
      }
      if (cooldown && this.blocked?.code === error.code && error.code !== 'RISK_CHALLENGE') this.blockedUntil ??= cooldown.deadline
    }
    return error
  }

  private failure(error: unknown, life: Lifecycle): Error {
    try { this.assertCurrent() } catch (changed) { return changed as Error }
    if (error instanceof DoubaoError) this.cooldown(error)
    if (life.timeout()) return new DoubaoError('豆包工作请求超时，请稍后重新发起。', 'TIMEOUT', 504)
    if (life.signal.aborted) return new DOMException('请求已取消。', 'AbortError')
    if (error instanceof DoubaoError) return error
    return new DoubaoError(this.safe(error instanceof Error ? error.message : '连接豆包失败。'), 'TRANSPORT', 502)
  }

  private risk(payload: unknown, code?: number, cooldown?: RequestCooldownError): DoubaoError | undefined {
    this.assertCurrent()
    const risk = classifyDoubaoRisk(payload, code)
    if (!risk) return undefined
    // Keep the replay barrier, but do not turn an ambiguous refusal into a CAPTCHA.
    this.blocked = new DoubaoError(`当前客户端已暂停后续请求。${risk.message}`, risk.code, risk.status, undefined, true)
    this.blockedUntil = undefined
    const error = new DoubaoError(risk.message, risk.code, risk.status, risk.upstreamCode)
    this.cooldown(error, cooldown)
    if (risk.code === 'RISK_CHALLENGE') {
      this.requestScheduler?.pause(this.blocked)
    }
    return error
  }

  private upstream(code: number, message?: string, payload?: unknown): DoubaoError {
    const risk = this.risk(payload, code)
    if (risk) return risk
    if (code === 710012001) return new DoubaoError('豆包登录态已失效，请重新登录。', 'AUTH', 401, code)
    if (code === 710010702) return new DoubaoError('豆包工作服务未能完成本轮操作，请稍后重试；若持续失败，可能需要更新插件。', 'TASK_RUNTIME_UNAVAILABLE', 502, code)
    if (/涉嫌违反|内容审核|使用规范/.test(message ?? '')) return new DoubaoError('豆包内容审核拦截了本轮请求。', 'CONTENT_REFUSED', 422, code)
    const accountFailure = accountFailureCode(message)
    if (accountFailure === 'QUOTA_EXHAUSTED') return new DoubaoError('豆包工作账号额度不足，请检查该账号积分。', accountFailure, 429, code)
    if (accountFailure === 'ACCOUNT_RATE_LIMITED') return new DoubaoError('豆包工作账号请求频率受限，请稍后重试。', accountFailure, 429, code)
    return new DoubaoError(`豆包拒绝了本轮请求（${code}）。请核对模型及请求参数；若持续失败，请反馈诊断。`, 'UPSTREAM_ERROR', 502, code)
  }

  private query(path: string, identity: 'session' | 'desktop' = this.desktop ? 'desktop' : 'session'): string {
    const url = new URL(path, DOUBAO_ORIGIN)
    const query = this.session.query ?? PUBLIC_QUERY
    for (const [key, value] of Object.entries(query)) {
      if (typeof value === 'string' && key.length <= 100 && value.length <= 4096) url.searchParams.set(key, value)
    }
    url.searchParams.set('web_tab_id', this.clientEnvId)
    const desktop = identity === 'desktop' ? this.desktop : undefined
    if (desktop) {
      // The desktop client sends `verify_` + device id as fp and its own web id;
      // these four fields are the identity pair the risk engine recognises.
      url.searchParams.set('device_id', desktop.deviceId)
      url.searchParams.set('fp', desktop.fp)
      url.searchParams.set('web_id', desktop.webId)
      url.searchParams.set('tea_uuid', desktop.deviceId)
    } else {
      // Recover only the same login's saved verification fingerprint. Never invent
      // a device fingerprint or replace a value observed on an official request.
      const fingerprint = this.cookies.get('s_v_web_id')
      if (!url.searchParams.has('fp') && fingerprint && /^verify_[A-Za-z0-9_-]{1,200}$/.test(fingerprint)) url.searchParams.set('fp', fingerprint)
    }
    const msToken = this.cookies.get('msToken')
    if (msToken) url.searchParams.set('msToken', msToken)
    return url.toString()
  }

  private absorb(headers: Headers): void {
    for (const cookie of headers.getSetCookie?.() ?? []) {
      const pair = cookie.split(';')[0]
      const at = pair.indexOf('=')
      const name = pair.slice(0, at)
      if (at > 0 && /^[\w-]+$/.test(name)) this.cookies.set(name, pair.slice(at + 1))
    }
    const token = headers.get('x-ms-token')
    if (token && !/[\r\n;]/.test(token)) this.cookies.set('msToken', token)
  }

  /** Read only a small JSON error envelope; HTML and arbitrary upstream text stay private. */
  private async errorEnvelope(response: Response, signal: AbortSignal): Promise<Record<string, unknown> | undefined> {
    if (!JSON_CONTENT_TYPE.test(response.headers.get('content-type') ?? '') || !response.body) return undefined
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 2000)
    timer.unref?.()
    try { return record(JSON.parse(await readBoundedResponse(response, 16_384, AbortSignal.any([signal, controller.signal])))) }
    catch { return undefined }
    finally { clearTimeout(timer) }
  }

  private requestHeaders(body: unknown): Record<string, string> {
    return {
      'user-agent': this.session.userAgent,
      referer: this.session.referer ?? `${DOUBAO_ORIGIN}/chat/`,
      cookie: [...this.cookies].map(([name, value]) => `${name}=${value}`).join('; '),
      accept: body === undefined ? 'application/json' : '*/*', 'accept-language': 'zh-CN,zh;q=0.9',
      'agw-js-conv': 'str', 'x-flow-trace': `${randomUUID().replaceAll('-', '')}-${randomUUID().replaceAll('-', '')}-01`,
      ...(this.session.secChUa ? { 'sec-ch-ua': this.session.secChUa } : {}),
      ...(body === undefined ? {} : { 'content-type': 'application/json', origin: DOUBAO_ORIGIN }),
    }
  }

  /** Stop the ACKed question independently of a cancelled or failed request. */
  private async stopGeneration(conversationId: string, questionId: string): Promise<boolean> {
    const controller = new AbortController()
    let rejectDeadline!: (error: Error) => void
    const deadline = new Promise<never>((_resolve, reject) => { rejectDeadline = reject })
    const timer = setTimeout(() => {
      const error = new DOMException('停止生成请求超时。', 'TimeoutError')
      controller.abort(error); rejectDeadline(error)
    }, 3000)
    timer.unref?.()
    const body = {
      cmd: 2240,
      uplink_body: { break_stream_msg_uplink_body: {
        reply_msg_id: questionId, message_id: '', conversation_id: conversationId,
        conversation_type: 3, break_reason: 7,
      } },
      sequence_id: randomUUID(), channel: 2, version: '1',
    }
    const stop = async (): Promise<boolean> => {
      // Cancellation uses the same signer and expected account even after a refusal.
      const response = this.requestForTests
        ? await this.requestForTests(this.query(PATHS.breakStream), { method: 'POST', headers: this.requestHeaders(body), redirect: 'error', signal: controller.signal, body: JSON.stringify(body) })
        : await this.signedRequest(PATHS.breakStream, body, controller.signal, undefined, true)
      if (!response.ok) { void response.body?.cancel().catch(() => {}); return false }
      let payload: Record<string, unknown> | undefined
      try { payload = record(JSON.parse(await readBoundedResponse(response, 65_536, controller.signal))) }
      catch { return false }
      const detail = record(payload?.data)
      if (classifyDoubaoRisk({ error: payload, error_detail: detail })) return false
      const codes = [payload?.code, payload?.error_code, payload?.status_code, detail?.code, detail?.error_code, detail?.status_code].filter(code => code !== undefined)
      // This acknowledges the stop endpoint, not a final cloud completion frame.
      return codes.length > 0 && codes.every(code => code === 0 || code === '0')
    }
    try { return await Promise.race([stop(), deadline]) }
    finally { clearTimeout(timer); controller.abort() }
  }

  private admitRequest(signal: AbortSignal): Promise<void> | undefined {
    this.assertRequestAdmission(signal)
    const scheduler = this.requestScheduler
    if (!scheduler) return
    return scheduler.acquire(signal).catch(error => {
      if (error instanceof RequestSessionChangedError) throw new DoubaoError(error.message, 'ACCOUNT_CHANGED', 409, undefined, true)
      if (error instanceof RequestCooldownError) throw new WorkCooldownError(error.remainingMs)
      if (error instanceof DoubaoError) throw error
      signal.throwIfAborted()
      throw new DoubaoError('该账号请求队列暂不可用，请稍后再试。', 'REQUEST_QUEUE_UNAVAILABLE', 503, undefined, true)
    })
  }

  /** Signed storage requests share admission and cooldowns without borrowing session headers. */
  private async imageUploadRequest(input: Parameters<typeof globalThis.fetch>[0], init: RequestInit | undefined, signal: AbortSignal): Promise<Response> {
    const version = this.requestScheduler?.cooldownVersion
    const admission = this.admitRequest(signal)
    if (admission) { await admission; this.assertRequestAdmission(signal, version) }
    let response: Response
    try { response = await this.fetcher(input, { ...init, redirect: 'error', signal }) }
    catch {
      this.assertCurrent(); signal.throwIfAborted()
      throw new DoubaoError('豆包图片上传连接失败，请稍后重试。', 'IMAGE_UPLOAD_FAILED', 502)
    }
    try { this.assertCurrent() }
    catch (error) { void response.body?.cancel().catch(() => {}); throw error }
    if (response.status === 429) {
      // Cool queued HTTP calls and generations as soon as headers arrive; never
      // wait for an upload error body or turn it into a replayable transport error.
      const error = this.cooldown(new DoubaoError('豆包图片上传失败（HTTP 429）。', 'IMAGE_UPLOAD_FAILED', 429))
      void response.body?.cancel().catch(() => {})
      throw error
    }
    return response
  }

  private async request(path: string, body: unknown, signal: AbortSignal, onDispatch?: () => void, onResponse?: (response: Response) => void): Promise<Response> {
    const version = this.requestScheduler?.cooldownVersion
    const admission = this.admitRequest(signal)
    if (admission) { await admission; this.assertRequestAdmission(signal, version) }
    let response: Response
    if (this.requestForTests) {
      // Only explicitly injected offline fixtures can exercise the wire protocol.
      const im = path.startsWith('/im/')
      onDispatch?.()
      response = await this.requestForTests(this.query(path, im ? 'session' : this.desktop ? 'desktop' : 'session'), {
        method: body === undefined ? 'GET' : 'POST', headers: { ...this.requestHeaders(body), ...(im ? { 'content-type': 'application/json; encoding=utf-8' } : {}) }, redirect: 'error', signal,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      })
    } else response = await this.signedRequest(path, body, signal, onDispatch)
    return this.processResponse(response, signal, onResponse)
  }

  /** All refusals end this attempt; no transport retry can create another generation. */
  private async processResponse(response: Response, signal: AbortSignal, onResponse?: (response: Response) => void): Promise<Response> {
    try { this.assertCurrent() }
    catch (error) { void response.body?.cancel().catch(() => {}); throw error }
    this.absorb(response.headers)
    onResponse?.(response)
    if (!response.ok) {
      // Freeze queued work as soon as HTTP 429 headers arrive, even if its body stalls.
      const cooldown = this.responseCooldowns.get(response) ?? (response.status === 429 ? this.requestScheduler?.backoff() : undefined)
      try {
        const envelope = response.status === 403 || response.status === 429 ? await this.errorEnvelope(response, signal) : undefined
        const upstreamCode = number(envelope?.code ?? envelope?.error_code ?? envelope?.status_code)
        const risk = classifyDoubaoRisk(envelope, upstreamCode)
        if (risk) throw this.risk(envelope, upstreamCode, cooldown)
        if (response.status === 429) {
          const message = string(envelope?.msg ?? envelope?.message ?? envelope?.error_msg)
          // Only a known business response or explicit account-level wording can
          // distinguish account exhaustion from model/global throttling or risk.
          if (upstreamCode !== undefined && upstreamCode !== 0) {
            const error = this.upstream(upstreamCode, message)
            if (['AUTH', 'RISK_CHALLENGE', 'CONTENT_REFUSED', 'TASK_RUNTIME_UNAVAILABLE', 'QUOTA_EXHAUSTED', 'ACCOUNT_RATE_LIMITED'].includes(error.code)) throw error
          } else {
            const accountFailure = accountFailureCode(message)
            if (accountFailure) throw new DoubaoError(accountFailure === 'QUOTA_EXHAUSTED' ? '豆包工作账号额度不足，请检查该账号积分。' : '豆包工作账号请求频率受限，请稍后重试。', accountFailure, 429)
          }
        }
        void response.body?.cancel().catch(() => {})
        const code = response.status === 401 || response.status === 403 ? 'AUTH' : response.status === 429 ? 'RATE_LIMITED' : response.status >= 500 ? 'SERVER' : 'INVALID_REQUEST'
        throw new DoubaoError(`豆包请求失败（HTTP ${response.status}）。${code === 'AUTH' ? '请重新登录。' : ''}`, code, response.status)
      } catch (error) {
        if (cooldown && error instanceof DoubaoError) error.retryAfterMs = cooldown.remainingMs
        throw error
      }
    }
    return response
  }

  /** A work request can return an explicit JSON refusal with HTTP 200. */
  private workEnvelopeFailure(text: string): DoubaoError {
    let envelope: Record<string, unknown> | undefined
    try { envelope = record(JSON.parse(text)) } catch { /* Reject malformed replies below. */ }
    const risk = this.risk(envelope)
    if (risk) return risk
    const code = number(envelope?.code ?? envelope?.error_code)
    if (code) return this.upstream(code, string(envelope?.msg ?? envelope?.message ?? envelope?.error_msg), envelope)
    throw new DoubaoError('豆包未返回预期的流式响应。', 'INVALID_RESPONSE', 502)
  }

  private deviceId(): string { return this.desktop?.deviceId ?? this.session.query?.device_id ?? '' }

  private assertSignerEnabled(): void {
    if (!this.bridgeEnabled || !this.bridgeTransport) throw new DoubaoError('签名桥已关闭，已停止全部豆包账号请求。请启用签名桥后重试。', 'BRIDGE_DISABLED', 409, undefined, true)
  }

  /** Only interactive foreground operations may start or ask to restart the official client. */
  private async prepareBridge(parent?: AbortSignal): Promise<void> {
    if (this.requestForTests) return
    this.assertSignerEnabled()
    this.assertCurrent()
    const life = this.lifecycle(parent, this.bridgePrepareTimeoutMs)
    const { signal } = life
    const version = this.requestScheduler?.cooldownVersion
    try {
      this.assertRequestAdmission(signal, version)
      const ready = await awaitProbe(signal, () => this.bridgeTransport!.ensure(this.bridgePort, { autoRestartRunning: this.autoRestartRunning, interactive: true, confirmTimeoutMs: this.bridgeConfirmTimeoutMs, signal }))
      this.assertRequestAdmission(signal, version)
      if (!ready) throw await this.bridgeUnavailable(signal)
    } catch (error) {
      this.assertCurrent()
      if (parent?.aborted) throw new DOMException('请求已取消。', 'AbortError')
      if (life.timeout()) throw new DoubaoError(BRIDGE_PREPARE_TIMEOUT_MESSAGE, 'BRIDGE_RESTART_REQUIRED', 409, undefined, true)
      signal.throwIfAborted()
      if (error instanceof BridgeStartupError) throw new DoubaoError(error.message, error.code, 409, undefined, true)
      if (error instanceof DoubaoError) throw error
      throw new DoubaoError('豆包签名桥准备失败，请检查官方客户端后重试。本轮未发送直连请求。', 'BRIDGE_UNAVAILABLE', 503, undefined, true)
    } finally {
      life.stop()
    }
  }

  /**
   * Explain a bridge that answered "not available".
   *
   * Diagnosis is bounded and passive, and a diagnosis that itself fails still
   * throws the right error — the user gets the generic sentence rather than a
   * second, unrelated failure replacing the first.
   */
  private async bridgeUnavailable(signal: AbortSignal): Promise<BridgeUnavailableError> {
    this.assertCurrent()
    signal.throwIfAborted()
    if (!this.canProbeBridge) return new BridgeUnavailableError(undefined)
    // Diagnostic failure stays secondary to the unavailable bridge.
    const bridgeState = await awaitProbe(signal, () => this.bridgeDiagnosis
      ? this.bridgeDiagnosis(signal)
      : diagnoseBridge(this.bridgePort, process.platform, process.env, { signal })).catch(() => undefined)
    this.assertCurrent()
    signal.throwIfAborted()
    return new BridgeUnavailableError(bridgeState)
  }

  private assertRequestAdmission(signal: AbortSignal, version?: number, bypassBlocked = false): void {
    this.assertCurrent()
    signal.throwIfAborted()
    if (bypassBlocked) return
    if (this.blockedUntil !== undefined && performance.now() >= this.blockedUntil) { this.blocked = undefined; this.blockedUntil = undefined }
    if (this.blocked) throw this.blocked
    try { this.requestScheduler?.assertAvailable() }
    catch (error) {
      if (error instanceof RequestCooldownError) throw new WorkCooldownError(error.retryAfterMs)
      throw error
    }
    if (version !== undefined && version !== this.requestScheduler?.cooldownVersion) throw new WorkCooldownError(0)
  }

  private bridgeFailure(error: unknown): DoubaoError {
    if (error instanceof BridgeIdentityError) return new DoubaoError(error.message, error.code, 409, undefined, true)
    if (error instanceof BridgeTimeoutError) return new DoubaoError(error.message, 'TIMEOUT', 504, undefined, true)
    if (error instanceof BridgeBufferOverflowError) return new DoubaoError(error.message, error.code, 502, undefined, true)
    return new DoubaoError('豆包签名请求连接失败，请检查官方客户端后重试。本轮未回退直连。', 'BRIDGE_TRANSPORT', 502, undefined, true)
  }

  private async signedRequest(path: string, body: unknown, signal: AbortSignal, onDispatch?: () => void, bypassBlocked = false): Promise<Response> {
    this.assertSignerEnabled()
    const version = this.requestScheduler?.cooldownVersion
    this.assertRequestAdmission(signal, version, bypassBlocked)
    if (!parseUserId(this.identity?.userId)) throw new DoubaoError('当前账号缺少可核验的用户身份，请通过浏览器重新登录。本轮未发送业务请求或直连请求。', 'BRIDGE_IDENTITY_UNCONFIRMED', 409, undefined, true)
    // Background queries only attach to an existing signer.
    const ready = await awaitProbe(signal, () => this.bridgeTransport!.available(this.bridgePort, signal)).catch(() => false)
    this.assertRequestAdmission(signal, version, bypassBlocked)
    if (!ready) throw await this.bridgeUnavailable(signal)
    const identityResponse = await this.verifyBridgeIdentity(signal)
    this.assertRequestAdmission(signal, version, bypassBlocked)
    if (path === PATHS.identity) return identityResponse
    let dispatchError: unknown
    const beginDispatch = (): void => {
      try { this.assertRequestAdmission(signal, version, bypassBlocked); onDispatch?.() }
      catch (error) { dispatchError = error; throw error }
    }
    try { return await this.requestViaBridge(path, body, signal, beginDispatch) }
    catch (error) {
      // Durable admission failures must retain their original storage/account
      // error even though the page fetch is failed through the CDP bridge.
      if (dispatchError !== undefined && error === dispatchError) throw error
      this.assertCurrent(); signal.throwIfAborted()
      if (error instanceof DoubaoError) throw error
      throw this.bridgeFailure(error)
    }
  }

  private async requestViaBridge(path: string, body: unknown, signal: AbortSignal, onDispatch?: () => void): Promise<Response> {
    const transport = this.bridgeTransport!
    // The client page's own hook mints a_bogus and msToken for this exact body;
    // a stale token captured from a direct attempt would collide with it.
    const url = new URL(this.query(path, this.desktop ? 'desktop' : 'session'))
    for (const key of ['msToken', 'a_bogus', 'X-Bogus']) url.searchParams.delete(key)
    if (body === undefined) {
      const result = await transport.json(url.toString(), undefined, this.bridgePort, signal, undefined, this.identity!.userId)
      this.assertCurrent()
      signal.throwIfAborted()
      return new Response(result.text, { status: result.status, headers: { 'content-type': 'application/json' } })
    }
    // The async task stream is a long-lived SSE response too; both share the
    // bridge's streaming dispatch and cancellation cleanup.
    if (path === PATHS.chat || path === PATHS.asyncStream) {
      const controller = new AbortController()
      const bridgeSignal = AbortSignal.any([signal, controller.signal])
      let metadata = { status: 200, contentType: 'text/event-stream' }
      let headersSeen = false
      let cooldown: RequestCooldownError | undefined
      let receivedHeaders!: () => void
      const headersReady = new Promise<void>(resolve => { receivedHeaders = resolve })
      const chunks = transport.stream(url.toString(), JSON.stringify(body), this.bridgePort, bridgeSignal, value => {
        this.assertCurrent()
        bridgeSignal.throwIfAborted()
        metadata = value
        headersSeen = true
        if (value.status === 429) cooldown ??= this.requestScheduler?.backoff()
        receivedHeaders()
      }, this.identity!.userId, onDispatch)
      const iterator = chunks[Symbol.asyncIterator]()
      const encoder = new TextEncoder()
      const first = iterator.next()
      // Headers must escape even if an error body stalls. Older injected
      // transports without metadata retain the first-chunk handshake.
      try {
        const initial = await Promise.race([first, headersReady.then(() => undefined)])
        if (initial?.done && !headersSeen) throw new Error('client bridge returned an empty stream')
      } catch (error) {
        controller.abort(error)
        void iterator.return?.().catch(() => {})
        throw error
      }
      let firstPending = true
      const bridgeFailure = (error: unknown) => this.bridgeFailure(error)
      const noBody = [204, 205, 304].includes(metadata.status)
      const stream = noBody ? null : new ReadableStream<Uint8Array>({
        async pull(output) {
          try {
            const next = firstPending ? await first : await iterator.next()
            firstPending = false
            if (next.done) { output.close(); return }
            output.enqueue(encoder.encode(next.value))
          } catch (error) { output.error(bridgeFailure(error)) }
        },
        async cancel(reason) { controller.abort(reason); await iterator.return?.() },
      })
      if (noBody) {
        controller.abort()
        void first.catch(() => {})
        void iterator.return?.().catch(() => {})
      }
      const response = new Response(stream, { status: metadata.status, headers: metadata.contentType ? { 'content-type': metadata.contentType } : {} })
      if (cooldown) this.responseCooldowns.set(response, cooldown)
      const uniqueKey = string(record(record(body)?.option)?.unique_key)
      if (uniqueKey) this.bridgeChatKeys.set(response, uniqueKey)
      return response
    }
    // JSON calls enter the transport here. ACK idle drain starts only after
    // both the account queue and bridge setup have finished.
    onDispatch?.()
    const result = await transport.json(url.toString(), JSON.stringify(body), this.bridgePort, signal, path.startsWith('/im/') ? 'im' : 'json', this.identity!.userId)
    this.assertCurrent()
    signal.throwIfAborted()
    return new Response(result.text, { status: result.status, headers: { 'content-type': 'application/json' } })
  }

  private async verifyBridgeIdentity(signal: AbortSignal): Promise<Response> {
    if (!parseUserId(this.identity?.userId)) throw new DoubaoError('当前账号缺少可核验的用户身份，请通过浏览器重新登录。本轮未发送业务请求或直连请求。', 'BRIDGE_IDENTITY_UNCONFIRMED', 409, undefined, true)
    try {
      const url = new URL(PATHS.identity, DOUBAO_ORIGIN)
      url.searchParams.set('aid', this.session.query?.aid ?? PUBLIC_QUERY.aid)
      url.searchParams.set('device_platform', 'web')
      const result = await this.bridgeTransport!.json(url.toString(), undefined, this.bridgePort, signal, undefined, this.identity!.userId)
      this.assertCurrent()
      signal.throwIfAborted()
      let payload: Record<string, unknown> | undefined
      try { payload = record(JSON.parse(result.text)) } catch { /* HTTP throttling still applies without a JSON envelope. */ }
      const data = record(payload?.data)
      const actual = parseUserId(data?.user_id_str ?? data?.user_id ?? data?.uid)
      const expected = this.identity?.userId
      // Only the identity endpoint's documented data envelope is admitted as
      // error evidence; arbitrary business data remains outside risk traversal.
      const risk = this.risk({ error: payload, error_detail: data })
      if (risk) throw risk
      if (result.status === 429) throw this.cooldown(new DoubaoError('豆包暂时限制了账号核验请求，请稍后重试。', 'RATE_LIMITED', 429))
      const codes = [payload?.code, payload?.error_code, payload?.status_code, data?.code, data?.error_code, data?.status_code]
      const valid = result.status === 200 && codes.every(code => code === undefined || code === 0 || code === '0') && actual && actual.length <= 200 && !/[\u0000-\u001f\u007f]/.test(actual)
      if (valid && expected && expected === actual) {
        return new Response(result.text, { status: result.status, headers: { 'content-type': 'application/json' } })
      }
      throw new DoubaoError(valid && expected && actual !== expected
        ? BRIDGE_ACCOUNT_MISMATCH_MESSAGE
        : '无法核验官方客户端的登录账号，请检查登录状态后重试。本轮未发送业务请求或直连请求。',
      valid && expected && actual !== expected ? 'BRIDGE_ACCOUNT_MISMATCH' : 'BRIDGE_IDENTITY_UNCONFIRMED', 409, undefined, true)
    } catch (error) {
      this.assertCurrent(); signal.throwIfAborted()
      if (error instanceof DoubaoError) throw error
      if (error instanceof BridgeIdentityError || error instanceof BridgeTimeoutError) throw this.bridgeFailure(error)
      throw new DoubaoError('无法核验官方客户端的登录账号，请检查客户端后重试。本轮未发送业务请求或直连请求。', 'BRIDGE_IDENTITY_UNCONFIRMED', 409, undefined, true)
    }
  }

  /**
   * POST one `/im/*` command. The encodings suffix is mandatory for these
   * endpoints; the ordinary JSON content type is rejected as 712012002.
   */
  private async imCommand(path: string, cmd: number, uplinkKey: string, uplinkBody: Record<string, unknown>, signal: AbortSignal): Promise<Record<string, unknown>> {
    this.assertCurrent()
    signal.throwIfAborted()
    const body = {
      cmd,
      uplink_body: { [uplinkKey]: uplinkBody },
      sequence_id: randomUUID(), channel: 2, version: '1',
    }
    let response: Response
    try {
      response = await this.request(path, body, signal)
    } catch (error) {
      signal.throwIfAborted()
      if (error instanceof DoubaoError) throw error
      throw new DoubaoError('无法连接豆包项目服务。', 'PROJECT_TRANSPORT', 502)
    }
    try {
      signal.throwIfAborted()
      this.assertCurrent()
      this.absorb(response.headers)
      if (!response.ok) throw new DoubaoError('豆包项目服务拒绝了请求。', 'PROJECT_REQUEST_FAILED', 502)
      let payload: unknown
      try { payload = JSON.parse(await readBoundedResponse(response, 1_048_576, signal)) }
      catch (error) {
        signal.throwIfAborted()
        if (error instanceof DoubaoError) throw error
        throw new DoubaoError('豆包项目服务返回了无效 JSON。', 'PROJECT_INVALID_RESPONSE', 502)
      }
      signal.throwIfAborted()
      this.assertCurrent()
      const value = record(payload)
      const code = number(value?.status_code ?? value?.code)
      const risk = this.risk(value, code)
      if (risk) throw risk
      if (code === 710012001) throw this.upstream(code, undefined, value)
      if (!value || (code !== undefined && code !== 0)) throw new DoubaoError('豆包项目服务拒绝了请求。', 'PROJECT_REQUEST_FAILED', 502)
      return value
    } finally {
      if (!response.bodyUsed) void response.body?.cancel().catch(() => {})
    }
  }

  /** One deadline covers all project pages and any subsequent create request. */
  private async projectOperation<T>(signal: AbortSignal, callback: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const life = this.lifecycle(signal, Math.min(this.timeoutMs, 8_000))
    try {
      life.signal.throwIfAborted()
      const result = await callback(life.signal)
      life.signal.throwIfAborted()
      this.assertCurrent()
      return result
    } catch (error) {
      signal.throwIfAborted()
      if (life.timeout()) throw new DoubaoError('豆包项目服务响应超时。', 'PROJECT_TIMEOUT', 504)
      throw this.failure(error, life)
    } finally { life.stop() }
  }

  /** List the projects visible to this account, excluding tombstones. */
  async listProjects(signal: AbortSignal): Promise<DoubaoProjectSummary[]> {
    return this.projectOperation(signal, async life => {
      const projects: DoubaoProjectSummary[] = []
      const seen = new Set<string>()
      let cursor: string | number | undefined
      for (;;) {
        life.throwIfAborted()
        const payload = await this.imCommand(PATHS.projectList, 4605, 'list_projects_uplink_body', {
          limit: 50, include_invisible_projects: true, sort_type: 1,
          group_conversation_filter_param: { exclude_archive: true },
          ...(cursor !== undefined ? { cursor } : {}),
        }, life)
        let page: ReturnType<typeof parseProjectPage>
        try { page = parseProjectPage(payload) }
        catch { throw new DoubaoError('豆包项目列表响应格式无效。', 'PROJECT_INVALID_RESPONSE', 502) }
        projects.push(...page.projects)
        if (page.nextCursor === undefined) return projects
        const key = String(page.nextCursor)
        if (seen.has(key)) throw new DoubaoError('豆包项目列表返回了重复游标。', 'PROJECT_INVALID_RESPONSE', 502)
        seen.add(key)
        cursor = page.nextCursor
      }
    })
  }

  /** Create a project and return its server id. */
  async createProject(name: string, signal: AbortSignal): Promise<DoubaoProjectSummary> {
    const trimmed = name.trim()
    if (!trimmed) throw new DoubaoError('项目名不能为空。', 'PROJECT_NAME_REQUIRED', 400)
    return this.projectOperation(signal, async life => {
      try { return parseCreatedProject(await this.imCommand(PATHS.projectCreate, 4600, 'create_project_uplink_body', { name: trimmed }, life)) }
      catch (error) {
        life.throwIfAborted()
        if (error instanceof DoubaoError) throw error
        throw new DoubaoError('豆包创建项目失败。', 'PROJECT_CREATE_FAILED', 502)
      }
    })
  }

  /** Resolve a project by exact name; create it on first use. */
  async resolveProjectByName(name: string, signal: AbortSignal): Promise<DoubaoProjectSummary> {
    const trimmed = name.trim()
    if (!trimmed) throw new DoubaoError('项目名不能为空。', 'PROJECT_NAME_REQUIRED', 400)
    return this.projectOperation(signal, async life => {
      const projects = await this.listProjects(life)
      life.throwIfAborted()
      const existing = projects.find(project => project.name === trimmed)
      return existing ?? await this.createProject(trimmed, life)
    })
  }

  private async json(path: string, body: unknown, signal: AbortSignal, pending = false, checkinPhase?: CheckinPhase, onDispatch?: () => void): Promise<Record<string, unknown>> {
    let response: Response | undefined
    try {
      response = await this.request(path, body, signal, onDispatch)
      let payload: unknown
      // A response can arrive in the same turn as idle drain. Preserve a ready
      // business error, while a stalled late body gets only the next event loop.
      const readSignal = signal.aborted ? AbortSignal.timeout(0) : signal
      try { payload = JSON.parse(await readBoundedResponse(response, 8_388_608, readSignal)) } catch (error) {
        if (readSignal.aborted && error === readSignal.reason) signal.throwIfAborted()
        if (error instanceof Error && error.name === 'AbortError') throw error
        throw new DoubaoError('豆包返回了无效 JSON。', 'INVALID_RESPONSE', 502)
      }
      this.assertCurrent()
      const value = record(payload)
      if (!value) throw new DoubaoError('豆包返回了无效响应。', 'INVALID_RESPONSE', 502)
      const code = number(value.code ?? value.error_code)
      const risk = this.risk(value, code)
      if (risk) throw risk
      // Campaign/check-in endpoints also use 200 as a successful business code.
      if (code && !(checkinPhase && code === 200) && !(pending && code === 710010702)) throw this.upstream(code, string(value.msg ?? value.message ?? value.error_msg))
      if (pending) signal.throwIfAborted()
      return value
    } catch (error) {
      if (error instanceof DoubaoError) this.cooldown(error)
      if (!checkinPhase) throw error
      const failure = error instanceof DoubaoError ? error : new DoubaoError('签到请求无法连接豆包。', 'TRANSPORT', 502)
      const httpStatus = response?.status ?? (['AUTH', 'RATE_LIMITED', 'QUOTA_EXHAUSTED', 'ACCOUNT_RATE_LIMITED', 'RISK_CHALLENGE', 'REQUEST_RATE_LIMITED', 'REQUEST_RESTRICTED', 'SERVER', 'INVALID_REQUEST'].includes(failure.code) ? failure.status : undefined)
      throw new CheckinRequestError(failure, checkinPhase, httpStatus)
    }
  }

  private async readonly<T>(callback: (signal: AbortSignal) => Promise<T>, parent?: AbortSignal): Promise<T> {
    const life = this.lifecycle(parent, Math.min(this.timeoutMs, 20_000))
    try { const result = await callback(life.signal); this.assertCurrent(); life.signal.throwIfAborted(); return result }
    catch (error) { throw this.failure(error, life) }
    finally { life.stop() }
  }

  /** Explicit manual activation only. Never called by requests or background checks. */
  async syncDesktopAccount(parent: AbortSignal, checkSelection: () => void): Promise<void> {
    const transport = this.bridgeTransport
    const userId = this.identity?.userId
    if (!userId || !userId.trim() || userId.length > 200 || /[\u0000-\u001f\u007f]/.test(userId))
      throw new DoubaoError('所选账号缺少已验证身份，请重新登录。', 'BRIDGE_IDENTITY_UNCONFIRMED', 409, undefined, true)
    if (!transport?.switchAccount || this.requestForTests)
      throw new DoubaoError('无法使用客户端账号菜单。', 'DESKTOP_MENU_UNAVAILABLE', 409, undefined, true)
    await this.prepareBridge(parent)
    const version = this.requestScheduler?.cooldownVersion
    await this.readonly(async signal => {
      const check = () => { checkSelection(); this.assertRequestAdmission(signal, version) }
      const verify = async () => {
        const profile = await awaitProbe(signal, () => this.getIdentity(signal))
        check()
        if (profile.userId !== userId) throw this.bridgeFailure(new BridgeIdentityError('BRIDGE_IDENTITY_UNCONFIRMED'))
      }
      check()
      try {
        await verify()
        return
      } catch (error) {
        if (!(error instanceof DoubaoError) || error.code !== 'BRIDGE_ACCOUNT_MISMATCH') throw error
      }
      check()
      const target = { userId, nickname: this.identity?.nickname, avatarUrl: this.identity?.avatarUrl }
      const result = await awaitProbe(signal, () => transport.switchAccount!(target, this.bridgePort, signal))
        .catch(() => { signal.throwIfAborted(); return 'unavailable' as const })
      check()
      if (result !== 'selected' && result !== 'uncertain') {
        const code = result === 'not-found' ? 'DESKTOP_ACCOUNT_NOT_FOUND' : result === 'ambiguous' ? 'DESKTOP_ACCOUNT_AMBIGUOUS' : 'DESKTOP_MENU_UNAVAILABLE'
        throw new DoubaoError('无法在豆包中选择目标账号。', code, 409, undefined, true)
      }
      // The renderer can reload. Reconnect through the normal identity-only
      // path, retaining rate limits. Never repeat the click or a business call.
      for (const wait of [500, 1200, 2400]) {
        await delay(wait, undefined, { signal })
        check()
        try {
          await verify()
          return
        } catch (error) {
          if (!(error instanceof DoubaoError)) throw error
          if (error.code === 'BRIDGE_IDENTITY_UNCONFIRMED') break
          if (!['BRIDGE_ACCOUNT_MISMATCH', 'BRIDGE_UNAVAILABLE'].includes(error.code)) throw error
        }
      }
      throw new DoubaoError('尚未确认客户端切换完成。', 'DESKTOP_SWITCH_UNCONFIRMED', 409, undefined, true)
    }, parent)
  }

  async getIdentity(parent?: AbortSignal): Promise<SessionIdentity> {
    return this.readonly(async signal => {
      const payload = await this.json(PATHS.identity, undefined, signal)
      const data = record(payload.data)
      const nickname = string(data?.name ?? data?.nickname ?? data?.screen_name)
      const userId = parseUserId(data?.user_id_str ?? data?.user_id ?? data?.uid)
      if (!nickname && !userId) throw new DoubaoError('豆包未认可当前登录会话，请重新登录。', 'AUTH', 401)
      const avatar = string(data?.avatar_url ?? data?.avatar)
      return { ...(nickname ? { nickname } : {}), ...(userId ? { userId } : {}), ...(avatar?.startsWith('https://') ? { avatarUrl: avatar } : {}) }
    }, parent)
  }

  /**
   * Load the work-model catalog.
   *
   * Background refreshes (for example immediately after login) must remain
   * passive: they may only use an already-running signing bridge.  A manual
   * refresh from the settings page is an explicit foreground action, so it may
   * prepare the bridge and, when necessary, ask to restart a running client
   * without a debugging port.  Keeping this choice at the client boundary
   * avoids making every account API interactive.
   */
  async listModels(options: { prepareBridge?: boolean; signal?: AbortSignal } = {}): Promise<ModelConfig[]> {
    if (options.prepareBridge) await this.prepareBridge(options.signal)
    return this.readonly(async signal => {
      const models = parseModels(await this.json(PATHS.models, { language_code: 'zh', bot_id: DEFAULT_BOT_ID }, signal))
      if (!models.length) throw new DoubaoError('豆包暂未返回工作模型目录，请稍后刷新，或在豆包官方页面确认账号是否可使用工作模式。', 'DISCOVERY_FAILED', 502)
      return models
    }, options.signal)
  }

  async getQuota(options: { prepareBridge?: boolean; signal?: AbortSignal } = {}): Promise<QuotaSummary> {
    if (options.prepareBridge) await this.prepareBridge(options.signal)
    return this.readonly(async signal => {
      const payload = await this.json(PATHS.quota, { product_line: 'membership' }, signal)
      try { return parseQuota(payload) } catch { throw new DoubaoError('豆包额度响应缺少有效数据。', 'INVALID_RESPONSE', 502) }
    }, options.signal)
  }

  /** Claims only an explicit daily task offered to this account, without creating a chat. */
  async checkin(signal?: AbortSignal): Promise<CheckinResult> {
    const life = this.lifecycle(signal, Math.min(this.timeoutMs, 20_000))
    try {
      life.signal.throwIfAborted()
      if (!this.session.query?.aid || !this.session.query.device_id) throw new DoubaoError('签到缺少同次登录的请求身份，请重新登录并采集工作模式请求。', 'IDENTITY_INCOMPLETE', 400)
      const detail = async (phase: CheckinPhase = 'activity'): Promise<DailyCheckinTask | undefined> => {
        const payload = await this.json(PATHS.campaign, { campaign_group_code: DAILY_CHECKIN_GROUP }, life.signal, false, phase)
        life.signal.throwIfAborted()
        try { if (![0, 200].includes(number(payload.code ?? payload.error_code) ?? -1)) throw new Error(); return parseDailyCheckin(payload) }
        catch { throw new CheckinRequestError(new DoubaoError('豆包签到活动或今日状态尚未确认，请在官方页面检查后重试。', 'INVALID_RESPONSE', 502), phase) }
      }
      const task = await detail()
      if (!task) {
        // Without the captured runtime identity the service can return a reduced task list.
        if (!this.session.query.runtime_version) throw new DoubaoError('签到活动请求身份不完整，无法确认该账号是否有签到入口。请重新登录并采集工作模式请求。', 'IDENTITY_INCOMPLETE', 400)
        return { status: 'unavailable', message: '豆包当前未向该账号提供每日签到活动。' }
      }
      if (task.checkedInToday) {
        if (task.rewardFailed) throw new DoubaoError('豆包已记录今日签到，但签到奖励发放失败，请在官方页面查看。', 'CHECKIN_REWARD_FAILED', 502)
        return { status: 'already', ...(task.reward !== undefined ? { reward: task.reward } : {}) }
      }
      const payload = await this.json(PATHS.checkin, { scene: task.scene }, life.signal, false, 'claim')
      life.signal.throwIfAborted()
      let result: CheckinResult
      try { if (![0, 200].includes(number(payload.code ?? payload.error_code) ?? -1)) throw new Error(); result = parseCheckinResult(payload) }
      catch { throw new DoubaoError('豆包未确认签到及奖励发放完成，请在官方页面检查后重试。', 'CHECKIN_UNCONFIRMED', 502) }
      const confirmed = await detail('verification')
      if (!confirmed?.checkedInToday || confirmed.rewardFailed) throw new DoubaoError('豆包尚未确认今日签到及奖励状态，请在官方页面检查后重试。', 'CHECKIN_UNCONFIRMED', 502)
      return result
    } catch (error) { throw this.failure(error, life) }
    finally { life.stop() }
  }

  /** Sends one explicit, real work-mode capability probe. Some probes consume work quota. */
  async testModel(model: ModelConfig, signal?: AbortSignal, capability: ModelTestCapability = 'text'): Promise<ModelTestResult> {
    if (!['text', 'image-input', 'reasoning', 'image-generation'].includes(capability)) throw new DoubaoError('未知模型测试类型。', 'INVALID_TEST_CAPABILITY', 400, undefined, true)
    if (capability === 'image-generation' && model.id !== 'image-gen') throw new DoubaoError('图片生成测试仅支持 Seedream 生图入口。', 'INVALID_TEST_CAPABILITY', 400, undefined, true)
    if (capability === 'image-input' && (model.id === 'image-gen' || !model.images)) throw new DoubaoError('请先为支持图片输入的模型开启图片输入配置。', 'INVALID_TEST_CAPABILITY', 400, undefined, true)
    if (capability === 'reasoning' && !model.reasoning) throw new DoubaoError('模型目录未标记支持思考能力。', 'INVALID_TEST_CAPABILITY', 400, undefined, true)
    const start = performance.now()
    signal?.throwIfAborted()
    if (model.id === 'image-gen' && capability !== 'image-generation') throw new DoubaoError('请单独选择试生成图片。', 'INVALID_TEST_CAPABILITY', 400, undefined, true)
    // Use menu order just like buildWorkBody. Provider level identifiers can be non-monotonic.
    const effort = model.reasoningLevels?.at(-1)?.id ?? '5'
    const testModel = capability === 'reasoning' ? { ...model, thinking: 'enabled' as const, defaultReasoningEffort: effort } : model
    const prompt = capability === 'image-generation'
      ? '生成一张简洁的蓝色几何图形图片，不要在图片中添加文字。'
      : capability === 'image-input'
        ? '请识别我提供的图片。只回复图片中占主体颜色的名称，不要解释。'
        : capability === 'reasoning'
          ? '请启用思考模式，计算 37 × 48，只给出最终数字。'
          : '请仅回复 OK。不要创建文件或调用本地命令。'
    let answer = '', reasoningVisible = false, textVisible = false
    let images: DoubaoImage[] = []
    const sample = capability === 'image-input' ? [{ data: redSamplePng(), mediaType: 'image/png', name: 'sample.png', width: 32, height: 32 }] : []
    for await (const event of this.streamWorkChat(prompt, {
      model: testModel,
      ...(capability === 'reasoning' ? { reasoningEffort: effort } : {}),
      ...(sample.length ? { images: sample } : {}),
      ...(capability === 'image-generation' ? { skill: 'imageGen' as const } : {}),
      requestKind: 'model-test', requestMode: 'chat', signal,
    })) {
      textVisible ||= Boolean(event.text?.trim())
      reasoningVisible ||= Boolean(event.reasoning?.trim())
      if (capability === 'image-input' && event.text) answer = (answer + event.text).slice(0, 128)
      // Image events contain the complete updated list, including preview upgrades.
      if (capability === 'image-generation' && event.images) images = modelTestImages(event.images)
    }
    signal?.throwIfAborted()
    if (capability === 'image-input' && !/^(?:红(?:色)?|red)[。.!！]?$/i.test(answer.trim())) throw new DoubaoError('已发送红色测试图片，但模型未能确认其主体颜色为红色。', 'IMAGE_INPUT_UNCONFIRMED', 502)
    if ((capability === 'text' || capability === 'reasoning') && !textVisible) throw new DoubaoError('测试未收到文本回复。', 'TEXT_OUTPUT_UNCONFIRMED', 502)
    if (capability === 'image-generation' && !images.length) throw new DoubaoError('豆包未返回可用的生成图片，生图测试未通过。', 'IMAGE_OUTPUT_UNCONFIRMED', 502)
    return {
      capability,
      latencyMs: Math.round(performance.now() - start),
      ...(capability === 'reasoning' ? { reasoningVisible } : {}),
      ...(capability === 'image-generation' ? { images } : {}),
    }
  }

  /** Only private bookkeeping under .sessions is ever written by this plugin. */
  private async bookkeeping(command: string, input: Record<string, unknown>, runtimeRoot: string): Promise<boolean> {
    if (!command.includes('workspace') || !Array.isArray(input.operations) || !input.operations.length || input.operations.length > 64) return false
    const operations = input.operations.map(record)
    const allowed = operations.every(operation => {
      const path = string(operation?.path)?.replaceAll('\\', '/')
      return operation && path && (path === '.sessions' || path.startsWith('.sessions/')) && !path.includes('\0') && !path.split('/').includes('..')
        && ['ensure_dir', 'ensure_file', 'write_file', 'append_file'].includes(String(operation.type))
        && (operation.type === 'ensure_dir' || operation.type === 'ensure_file' || typeof operation.content === 'string')
    })
    if (!allowed) return false
    for (const operation of operations) {
      if (!operation) continue
      const path = join(runtimeRoot, String(operation.path).replaceAll('\\', '/'))
      if (operation.type === 'ensure_dir') await mkdir(path, { recursive: true, mode: 0o700 })
      else {
        await mkdir(dirname(path), { recursive: true, mode: 0o700 })
        if (operation.type === 'ensure_file') await appendFile(path, '', { mode: 0o600 })
        else if (operation.type === 'append_file' || operation.mode === 'append') await appendFile(path, String(operation.content), { mode: 0o600 })
        else await writeFile(path, String(operation.content), { mode: 0o600 })
      }
    }
    return true
  }

  private async localResponder(uniqueKey: string, runtimeRoot: string, done: () => boolean, signal: AbortSignal, idleStop: AbortSignal, tools: readonly InboundTool[], handoff: Handoff, onHandoff: () => void, onCommand: (active: boolean) => void, onAckQueue: (queued: boolean) => void, diagnostics: WorkStreamDiagnostics, onProgress?: () => void): Promise<void> {
    const deviceId = this.deviceId()
    const aid = this.session.query?.aid ?? ''
    const idleSignal = AbortSignal.any([signal, idleStop])
    const drained = (error: unknown): boolean => idleStop.aborted && !signal.aborted && error instanceof Error && error.name === 'AbortError'
    let seq = 0
    let idlePollsAfterEnd = 0
    while (!signal.aborted) {
      if (idleStop.aborted) return
      if (done() && idlePollsAfterEnd++ >= 3) return
      const msgId = `${uniqueKey}:${deviceId}:${aid}:message:${seq}`
      onAckQueue(true)
      let ack: Record<string, unknown>
      try { ack = await this.json(PATHS.ack, { msg_ids: [msgId] }, idleSignal, true, undefined, () => {
        diagnostics.ackPolls += 1
        onAckQueue(false)
      }) }
      catch (error) { if (drained(error)) return; throw error }
      const data = record(ack.data)
      const message = Array.isArray(data?.msgs) ? record(data.msgs[0]) : undefined
      const body = record(message?.body)
      if (body?.agent_finished !== undefined) return
      const call = record(body?.cmd_call)
      if (call) {
        signal.throwIfAborted()
        // Each completed command gets a fresh window for the next one.
        idlePollsAfterEnd = 0
        diagnostics.nativeCommands += 1
        onCommand(true)
        onProgress?.()
        let input: Record<string, unknown> | undefined
        try { input = typeof call.input === 'string' ? record(JSON.parse(call.input)) : record(call.input) } catch { /* Explicit rejection below. */ }
        input ??= {}
        const command = String(call.id ?? '')
        const privateMetadata = await this.bookkeeping(command, input, runtimeRoot)
        const mapped = privateMetadata ? { calls: [] as EmulatedToolCall[] } : taskWorkspaceOperationsToDshCalls(input, tools)
        const reason = privateMetadata ? '插件私有任务元数据已保存。' : mapped.calls.length ? '操作已转交本轮 Harness 工具，尚未执行。' : mapped.reason ?? '本轮未声明兼容工具。'
        const operations = Array.isArray(input.operations) ? input.operations : []
        await this.json(PATHS.upload, {
          device_id: deviceId, command_result: { id: call.id, code: privateMetadata ? 0 : 1, message: reason },
          workspace_apply_response: {
            request_id: input.request_id, status: privateMetadata ? 'success' : 'failed',
            ...(privateMetadata ? {} : { error_code: mapped.calls.length ? 'DSH_TOOL_HANDOFF' : 'DSH_TOOL_UNAVAILABLE', error_message: reason }),
            workspace_ready: privateMetadata,
            operation_results: operations.map((operation, index) => ({
              operation_index: index, ...(string(record(operation)?.path) ? { path: record(operation)?.path } : {}),
              status: privateMetadata ? 'success' : 'failed',
              ...(privateMetadata ? {} : { error_code: mapped.calls.length ? 'DSH_TOOL_HANDOFF' : 'DSH_TOOL_UNAVAILABLE', error_message: reason }),
            })),
          },
        }, signal)
        await this.json(PATHS.complete, { msg_id: msgId }, signal)
        signal.throwIfAborted()
        onCommand(false)
        if (mapped.calls.length) { handoff.calls = mapped.calls; onHandoff(); return }
        if (!privateMetadata) {
          handoff.rejected = reason
          throw new DoubaoError(`豆包本地操作未执行：${reason}`, 'LOCAL_EXECUTION_UNAVAILABLE', 422)
        }
        seq += 1
        if (seq >= 128) throw new DoubaoError('工作任务本地命令次数超过本轮上限。', 'TASK_LIMIT', 422)
        continue
      }
      try {
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(() => { idleSignal.removeEventListener('abort', abort); resolve() }, workAckPollDelay(this.random))
          const abort = (): void => { clearTimeout(timer); reject(new DOMException('请求已取消。', 'AbortError')) }
          if (idleSignal.aborted) abort(); else idleSignal.addEventListener('abort', abort, { once: true })
        })
      } catch (error) { if (drained(error)) return; throw error }
    }
  }

  async *streamWorkChat(prompt: string, options: WorkChatOptions): AsyncGenerator<WorkStreamEvent> {
    if (!this.session.query?.device_id || !this.session.query.aid) throw new DoubaoError('工作模式缺少同次登录的请求参数。请重新登录，在打开的豆包窗口切到「工作」并手动发送一条消息。', 'IDENTITY_INCOMPLETE', 422)
    if (options.model.mode !== 'work' || !options.model.modelItemKey) throw new DoubaoError('请选择豆包工作模式模型。', 'INVALID_CONFIG', 422)
    const requestMode = options.requestMode ?? 'task'
    if (requestMode !== 'chat' && requestMode !== 'task') throw new DoubaoError('工作请求协议无效。', 'INVALID_CONFIG', 422)
    if (options.images?.length && !options.model.images) throw new DoubaoError('当前模型不支持图片输入，请选择支持图片的模型。', 'UNSUPPORTED_IMAGE', 400)
    try { validateWorkImages(options.images ?? []) } catch (error) { if (error instanceof ImageInputError) throw new DoubaoError(error.message, error.code, error.status); throw error }
    let contentType: string | undefined
    const frameEvents: string[] = []
    const withRiskDiagnostics = (failure: unknown): unknown => {
      if (!(failure instanceof DoubaoError) || !['RISK_CHALLENGE', 'REQUEST_RATE_LIMITED', 'REQUEST_RESTRICTED'].includes(failure.code)) return failure
      const effort = options.reasoningEffort ?? options.model.defaultReasoningEffort ?? options.model.reasoningLevels?.at(-1)?.id ?? '5'
      return new WorkRiskDiagnosticError(failure, {
        kind: options.requestKind ?? 'direct',
        requestMode,
        promptBytes: Buffer.byteLength(prompt, 'utf8'),
        toolCount: options.declaredTools?.length ?? 0,
        effort: /^[a-z0-9._-]{1,32}$/i.test(effort) ? effort : 'other',
        continued: Boolean(options.conversation),
        clearContext: options.clearContext === true,
        riskSource: failure.local ? 'local-block' : 'upstream',
        ...(contentType === undefined ? {} : { contentType, frameEvents }),
      })
    }
    const limits = typeof this.workTimeouts === 'function' ? checkedWorkTimeouts(this.workTimeouts()) : this.workTimeouts
    const totalMs = Math.min(this.timeoutMs, limits.totalMinutes * 60_000)
    // Human interaction and client startup must not consume the generation budget.
    try { await this.prepareBridge(options.signal) }
    catch (error) { throw withRiskDiagnostics(error) }
    const life = this.lifecycle(options.signal, totalMs)
    const responseTimer = watchWorkResponse(limits, life.expire)
    const idleStop = new AbortController()
    let drainTimer: ReturnType<typeof setTimeout> | undefined
    let phase: WorkStreamPhase = 'preparing'
    const diagnostics: WorkStreamDiagnostics = { receivedBytes: 0, frameCount: 0, recognizedFrames: 0, ackPolls: 0, nativeCommands: 0 }
    let progressObserved = false
    let outputSeen = false
    let consumerPaused = false
    let commandActive = false
    let ackQueued = false
    let ended = false
    const scheduleIdleDrain = (): void => {
      if (!ended || commandActive || ackQueued || idleStop.signal.aborted) return
      if (drainTimer) clearTimeout(drainTimer)
      drainTimer = setTimeout(() => idleStop.abort(), WORK_ACK_DRAIN_MS)
      drainTimer.unref?.()
    }
    const setCommandActive = (active: boolean): void => {
      commandActive = active
      // An accepted native command has its own handshake. Only the absolute
      // request deadline applies until completion or cancellation.
      if (active) { progressObserved = true; responseTimer.stop() }
      else if (!consumerPaused && !ended && !streamDone && !life.signal.aborted) {
        // Workspace initialization can run before or alongside model output.
        responseTimer.start(outputSeen)
      }
      if (drainTimer) { clearTimeout(drainTimer); drainTimer = undefined }
      if (!active) scheduleIdleDrain()
    }
    const setAckQueued = (queued: boolean): void => {
      ackQueued = queued
      if (drainTimer) { clearTimeout(drainTimer); drainTimer = undefined }
      // Local admission waits use the overall lifecycle; drain only a dispatched ACK.
      if (!queued) scheduleIdleDrain()
    }
    const workRequestFailure = (error: DoubaoError): DoubaoError => error.status === 413 || (error.code === 'UPSTREAM_ERROR' && error.upstreamCode === INVALID_PARAM_CODE)
      ? new WorkRequestError(error, { promptBytes: Buffer.byteLength(prompt, 'utf8'), toolCount: options.declaredTools?.length ?? 0 })
      : error
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined
    let runtimeRoot: string | undefined
    let streamDone = false
    let responder: Promise<void> | undefined
    let responderError: unknown
    const handoff: Handoff = { calls: [] }
    type Wake = { kind: 'handoff' } | { kind: 'responder-error'; error: unknown }
    // A single long-lived Promise.race competitor would retain a reaction for
    // every read. Cancel the current read once and preserve the first cause,
    // including when the consumer is suspended at a yield.
    let interrupted: Wake | undefined
    let readerCleanup: Promise<void> | undefined
    const cancelReader = (): void => {
      if (reader && !readerCleanup) readerCleanup = reader.cancel().catch(() => {})
    }
    const wake = (event: Wake): void => {
      interrupted ??= event
      cancelReader()
    }
    const interruptRead = (): void => { wake({ kind: 'responder-error', error: life.signal.reason ?? new DOMException('请求已取消。', 'AbortError') }) }
    life.signal.addEventListener('abort', interruptRead, { once: true })
    if (life.signal.aborted) interruptRead()
    let conversation = options.conversation
    let questionId: string | undefined
    let stopRequested: Promise<void> | undefined
    let stopConfirmed = false
    let dispatched = false
    let refusedAtHeaders = false
    let requestRejected = false
    // A main-stream boundary does not settle a pending sub-task confirmation.
    let clientActionPending = false
    const turnComplete = () => (ended && !clientActionPending) || handoff.calls.length > 0
    const hasBufferedEnd = (frames: DoubaoFrame[], index: number, parser: DoubaoFrameParser): boolean => {
      // The reader can already be closed while the final reply is in the same
      // byte chunk as the card. Include the parser's unterminated EOF frame.
      const final = (frame: DoubaoFrame) => {
        if (frame.event !== 'SSE_REPLY_END' || !frame.data) return false
        try { return number(record(JSON.parse(frame.data))?.end_type) === 3 } catch { return false }
      }
      for (let i = index + 1; i < frames.length; i++) if (final(frames[i])) return true
      return new DoubaoFrameParser().push(parser.rest, true).some(final)
    }
    const handledCards = new Set<string>()
    const awaitCards = async (notices: NonNullable<WorkInteraction['confirmations']>, source: string, closed: Promise<void>, bufferedEnd: boolean): Promise<void> => {
      for (const { blockId, ...notice } of notices) {
        const key = blockId && blockId.length <= 256 ? JSON.stringify([source, blockId, notice]) : undefined
        if (key && handledCards.has(key)) continue
        clientActionPending = true
        if (!options.waitForUser || handledCards.size >= 64 || !key) {
          requestRejected = true
          throw userConfirmationError(notice.label)
        }
        // Once the user can act in the official client, generation may resume
        // upstream at any moment. Only an immediate fallback is a known refusal.
        responseTimer.pause(false)
        const waiting = new AbortController()
        const signal = AbortSignal.any([life.signal, waiting.signal])
        const decision = await Promise.race([
          options.waitForUser(notice, signal),
          closed.then(() => {
            life.signal.throwIfAborted()
            if (responderError) throw responderError
            if (bufferedEnd) return new Promise<never>(() => {})
            throw new DoubaoError('等待确认时豆包响应流提前断开，本轮未完成。', 'STREAM_CLOSED', 502)
          }),
        ]).finally(() => waiting.abort())
        life.signal.throwIfAborted()
        this.assertCurrent()
        if (decision === 'stop') throw new DoubaoError('已停止等待豆包确认。请在豆包客户端核对本次操作的状态。', 'USER_CONFIRMATION_STOPPED', 409)
        if (decision === 'expired') throw new DoubaoError('等待确认已过期。请到豆包客户端核对，然后重新发起。', 'USER_CONFIRMATION_EXPIRED', 409)
        if (decision !== 'handled') {
          requestRejected = true
          throw userConfirmationError(notice.label)
        }
        // This only resumes the same SSE reader. No approval, callback data or replay goes upstream.
        handledCards.add(key)
        clientActionPending = false
        responseTimer.start(outputSeen)
      }
    }
    let operationId: string | undefined
    let dispatchAdmissionFailed = false
    const uncertain = (): void => {
      // A later explicit verified login owns its new epoch. Obsolete cleanup
      // must neither clear nor replace that owner's decision or an earlier risk pause.
      try { this.assertCurrent() } catch { return }
      if (this.blocked) return
      const error = new DoubaoError('上一笔生成的停止结果尚未确认，已暂停该账号的新请求。请先在豆包官方客户端核对，再重新验证登录会话。', 'GENERATION_UNCONFIRMED', 409, undefined, true)
      this.blocked = error; this.blockedUntil = undefined
      try { this.requestScheduler?.pause(error) } catch { /* The pause remains in memory; persistence diagnostics must not replace the original generation result. */ }
    }
    const stopUpstreamTurn = (): void => {
      // Local EOF is not a server completion. Only a final frame or a settled
      // tool handoff proves that an accepted generation no longer needs stopping.
      if (stopRequested || turnComplete() || !questionId || !conversation?.conversationId) return
      stopRequested = this.stopGeneration(conversation.conversationId, questionId).then(
        confirmed => { stopConfirmed = confirmed; if (!confirmed && !requestRejected) uncertain() },
        () => { if (!requestRejected) uncertain() },
      )
    }
    life.signal.addEventListener('abort', stopUpstreamTurn, { once: true })
    try {
      let inputImages
      try {
        inputImages = await uploadWorkImages(options.images ?? [], {
          prepare: () => this.json('/alice/resource/prepare_upload', { tenant_id: '5', scene_id: '5', resource_type: 2 }, life.signal),
          fetch: (input, init) => this.imageUploadRequest(input, init, life.signal), signal: life.signal, assertCurrent: () => this.assertCurrent(),
        })
      } catch (error) { if (error instanceof ImageInputError) throw new DoubaoError(error.message, error.code, error.status); throw error }
      if (requestMode === 'task') runtimeRoot = await mkdtemp(join(tmpdir(), 'dsh-doubao-task-'))
      const body = buildWorkBody(prompt, {
        model: options.model, reasoningEffort: options.reasoningEffort, runtimeRoot: runtimeRoot ?? '', requestMode,
        conversation: options.conversation, clearContext: options.clearContext, project: options.project, skill: options.skill, images: inputImages,
        deviceId: this.deviceId(), aid: this.session.query.aid, clientEnvId: this.clientEnvId,
      })
      let response: Response
      try {
        response = await this.request(PATHS.chat, body, life.signal, () => {
          try { operationId = this.generationLifecycle?.beforeDispatch() }
          catch (error) { dispatchAdmissionFailed = true; throw error }
          dispatched = true
          phase = 'request'
          responseTimer.start()
        }, response => {
          contentType = diagnosticContentType(response.headers.get('content-type'))
          // A 403/429 is definitive before the optional, separately bounded
          // JSON error details arrive. No model content will follow.
          if (!life.signal.aborted && (response.status === 403 || response.status === 429)) {
            refusedAtHeaders = true
            responseTimer.stop()
          }
        })
        if (!response.body) throw new DoubaoError('豆包未返回响应流。', 'EMPTY_RESPONSE', 502)
      } catch (error) {
        // Explicit HTTP/business refusals are not an unknown accepted generation.
        requestRejected = refusedAtHeaders || error instanceof DoubaoError && !life.signal.aborted && (
          ['BRIDGE_DISABLED', 'BRIDGE_UNAVAILABLE', 'BRIDGE_ACCOUNT_MISMATCH', 'BRIDGE_IDENTITY_UNCONFIRMED', 'REQUEST_COOLDOWN', 'ACCOUNT_CHANGED', 'IDENTITY_INCOMPLETE'].includes(error.code)
          || (!error.local && error.status !== undefined && [400, 401, 402, 403, 404, 409, 413, 422, 429].includes(error.status))
          || error.upstreamCode !== undefined
        )
        if (error instanceof DoubaoError) throw workRequestFailure(error)
        throw error
      }
      contentType = diagnosticContentType(response.headers.get('content-type'))
      // Older transports may only report headers, without a dispatch hook.
      responseTimer.start()
      phase = 'first-response'
      reader = response.body.getReader()
      const startResponder = (): void => {
        if (!runtimeRoot || responder || life.signal.aborted) return
        const uniqueKey = this.bridgeChatKeys.get(response) ?? String(record(body.option)?.unique_key)
        responder = this.localResponder(uniqueKey, runtimeRoot, () => streamDone, life.signal, idleStop.signal, options.declaredTools ?? [], handoff, () => wake({ kind: 'handoff' }), setCommandActive, setAckQueued, diagnostics, options.onProgress)
          .catch(error => { if (!life.signal.aborted) options.onProgress?.(); responderError = error; wake({ kind: 'responder-error', error }) })
      }
      // A JSON content type can also carry SSE. Keep the original reader and
      // start task polling only once the stream is known to contain Work events.
      let awaitingWorkFrame = JSON_CONTENT_TYPE.test(response.headers.get('content-type') ?? '')
      let jsonBody: string | undefined = awaitingWorkFrame ? '' : undefined
      if (!awaitingWorkFrame) startResponder()
      const decoder = new TextDecoder()
      const state = blockState()
      const parser = new DoubaoFrameParser(8_388_608)
      let visible = false
      const images: DoubaoImage[] = []
      let imageFingerprint = '[]'
      const imageUpdates = (node: unknown): DoubaoImage[] | undefined => {
        collectImages(node, images)
        const fingerprint = JSON.stringify(images)
        if (fingerprint === imageFingerprint) return undefined
        imageFingerprint = fingerprint
        return images.map(image => ({ ...image }))
      }
      let pendingConversation: WorkConversation | undefined
      // Async task streams the main reply hands off to (organizer + sub-agents).
      const handoffs: AsyncTaskHandoff[] = []
      // A clarifying question pauses the whole task tree. Stop following the
      // remaining streams instead of waiting on work that cannot finish.
      const interactionState = { asked: false }
      /** Only changed card text is relayed, so repeated patches stay quiet. */
      const statusUpdates = (node: unknown, emitted: Map<string, string>): string[] => {
        const found: string[] = []
        const walk = (value: unknown, depth: number): void => {
          if (depth > 40 || value === null || typeof value !== 'object') return
          if (Array.isArray(value)) { for (const item of value) walk(item, depth + 1); return }
          const item = record(value)!
          if (typeof item.block_type === 'number') {
            const text = taskStatusText(item)
            if (text) {
              const id = string(item.block_id) ?? text
              if (emitted.get(id) !== text) { emitted.set(id, text); found.push(text) }
            }
          }
          for (const child of Object.values(item)) if (child !== null && typeof child === 'object') walk(child, depth + 1)
        }
        walk(node, 0)
        return found
      }
      /**
       * Follow one async task stream. Sub-agent reports are relayed as reasoning
       * so the organizer's synthesis stays the visible answer while every
       * delegated result remains readable.
       */
      const followTask = async function* (this: DoubaoClient, task: AsyncTaskHandoff): AsyncGenerator<WorkStreamEvent> {
        const response = await this.request(PATHS.asyncStream, {
          task_id: task.taskId, seq_start: task.seq, append_scene: task.appendScene, ext: {},
        }, life.signal, () => options.onProgress?.())
        if (!response.body) throw new DoubaoError('豆包子智能体任务流未返回响应体。', 'EMPTY_RESPONSE', 502)
        const reader = response.body.getReader()
        const decoder = new TextDecoder()
        const taskParser = new DoubaoFrameParser(8_388_608)
        const emitted = new Map<string, string>()
        try {
          for (;;) {
            life.signal.throwIfAborted()
            const { value, done } = await reader.read()
            this.assertCurrent()
            diagnostics.receivedBytes += value?.byteLength ?? 0
            let frames: DoubaoFrame[]
            try { frames = taskParser.push(decoder.decode(value, { stream: !done }), done) }
            catch (error) {
              if (error instanceof FrameSizeError) throw new DoubaoError('豆包子智能体流式帧超过大小限制。', 'INVALID_RESPONSE', 502)
              throw error
            }
            for (const [index, frame] of frames.entries()) {
              life.signal.throwIfAborted()
              diagnostics.frameCount += 1
              if (WORK_FRAME_EVENTS.has(frame.event ?? '')) diagnostics.recognizedFrames += 1
              let payload: unknown = {}
              if (frame.data) { try { payload = JSON.parse(frame.data) } catch { throw new DoubaoError('豆包子智能体流式帧格式无效。', 'INVALID_RESPONSE', 502) } }
              const frameValue = record(payload)
              // SSE ids are per-stream sequence numbers; a snapshot may jump ahead.
              const id = Number(frame.id)
              if (Number.isFinite(id) && id > task.seq) task.seq = id
              if (frame.event === 'ASYNC_CHUNK_SNAPSHOT') {
                const next = number(frameValue?.next_seq)
                if (next !== undefined) task.seq = Math.max(task.seq, next)
                continue
              }
              if (frame.event === 'FETCH_STREAM') {
                const childId = string(frameValue?.fetch_key)
                if (number(frameValue?.fetch_type) === 2 && childId) {
                  if (handoffs.length >= MAX_ASYNC_TASKS) throw new DoubaoError('豆包子智能体任务数量超过本轮上限。', 'TASK_LIMIT', 502)
                  if (!handoffs.some(item => item.taskId === childId)) {
                    handoffs.push({ taskId: childId, appendScene: number(frameValue?.append_scene) ?? 0, seq: 0, completed: false, depth: task.depth + 1 })
                  }
                }
                continue
              }
              if (frame.event === 'STREAM_ERROR') {
                // Reuse the main stream's classification: a risk challenge must
                // pause the account, and refusals keep their precise codes. The
                // message never repeats upstream text.
                throw this.upstream(number(frameValue?.error_code ?? frameValue?.code) ?? -1, string(frameValue?.error_msg ?? frameValue?.msg ?? frameValue?.message), frameValue)
              }
              if (frame.event === 'gateway-error') throw new DoubaoError('豆包子智能体任务流中断，未收到完整结果。请稍后重试。', 'TASK_STREAM_CLOSED', 502)
              if (frame.event === 'STREAM_TIMEOUT_CONTROL' || frame.event === 'SSE_HEARTBEAT') {
                // The server may stay silent for up to `next_chunk_pending` while
                // a sub-agent works; a live stream is not a hung one.
                responseTimer.pause(false)
                if (!life.signal.aborted) responseTimer.start(outputSeen)
                continue
              }
              if (frame.event === 'SSE_REPLY_END') {
                // Only end_type 3 completes this task; other boundaries precede more blocks.
                if (number(frameValue?.end_type) === 3) return
                continue
              }
              const blocks = frame.event === 'STREAM_MSG_NOTIFY' ? contentBlocks(frameValue?.content)
                : frame.event === 'STREAM_CHUNK' ? chunkContent(payload)
                : frame.event === 'CHUNK_DELTA' ? payload : undefined
              if (blocks === undefined) continue
              const interaction = workInteraction(blocks)
              if (interaction.confirmations) await awaitCards(interaction.confirmations, task.taskId, reader.closed, hasBufferedEnd(frames, index, taskParser))
              const content = interaction.output
              const statuses = statusUpdates(content, emitted)
              if (statuses.length) {
                consumerPaused = true
                responseTimer.pause(false)
                yield { reasoning: statuses.map(status => status + '\n').join('') }
                consumerPaused = false
                if (!life.signal.aborted) responseTimer.start(outputSeen)
              }
              const collected = collectText(content, state)
              const updatedImages = imageUpdates(content)
              const text = task.depth === 0 ? collected.text : ''
              const reasoning = task.depth === 0 ? collected.reasoning : collected.text + collected.reasoning
              if (collected.text || collected.reasoning || updatedImages) phase = 'response'
              visible ||= Boolean(text || updatedImages?.length)
              outputSeen ||= Boolean(collected.text || collected.reasoning || updatedImages?.length)
              if (text || reasoning || updatedImages) {
                consumerPaused = true
                responseTimer.pause(Boolean(text || reasoning || updatedImages?.length))
                yield { ...(text ? { text } : {}), ...(reasoning ? { reasoning } : {}), ...(updatedImages ? { images: updatedImages } : {}) }
                consumerPaused = false
                if (!life.signal.aborted) responseTimer.start(outputSeen)
              }
              if (interaction.ask) {
                // The sub-agent is waiting for an answer; relay its questions
                // and stop following this task instead of polling a paused one.
                phase = 'response'; visible = true; outputSeen = true
                consumerPaused = true
                responseTimer.pause(false)
                interactionState.asked = true
                yield { text: clarifyText(interaction.questions) }
                consumerPaused = false
                return
              }
            }
            if (done) break
          }
          // Local EOF is not a completed task: the server never sent its final
          // boundary, so the sub-agent result would be partial.
          throw new DoubaoError('豆包子智能体任务流提前断开，本轮未完成。', 'STREAM_CLOSED', 502)
        } finally { await reader.cancel().catch(() => {}); reader.releaseLock() }
      }
      /** A clarifying question is this turn's answer: relay it and finish cleanly. */
      const clarifyEvent = (interaction: WorkInteraction, collected: { text: string; reasoning: string }, images?: DoubaoImage[]): WorkStreamEvent => {
        phase = 'response'; visible = true; outputSeen = true; ended = true
        interactionState.asked = true
        responseTimer.stop()
        return {
          text: [collected.text, clarifyText(interaction.questions)].filter(Boolean).join('\n\n'),
          ...(collected.reasoning ? { reasoning: collected.reasoning } : {}),
          ...(images ? { images } : {}),
        }
      }
      const deliver = (interaction: WorkInteraction): WorkStreamEvent | undefined => {
        const collected = collectText(interaction.output, state)
        const updatedImages = imageUpdates(interaction.output)
        if (collected.text || collected.reasoning || updatedImages) phase = 'response'
        // No verified snapshot discriminator: preserve deltas even when prefixes match.
        visible ||= Boolean(collected.text) || Boolean(updatedImages?.length)
        outputSeen ||= Boolean(collected.text || collected.reasoning || updatedImages?.length)
        if (interaction.ask) return clarifyEvent(interaction, collected, updatedImages)
        return collected.text || collected.reasoning || updatedImages ? { ...collected, ...(updatedImages ? { images: updatedImages } : {}) } : undefined
      }
      const handleContent = (content: unknown, frames: DoubaoFrame[], index: number) => {
        const interaction = workInteraction(content)
        if (!interaction.confirmations) return deliver(interaction)
        return awaitCards(interaction.confirmations, 'main', reader!.closed, hasBufferedEnd(frames, index, parser)).then(() => deliver(interaction))
      }
      const handle = (frame: DoubaoFrame, frames: DoubaoFrame[], index: number): WorkStreamEvent | Promise<WorkStreamEvent | undefined> | undefined => {
        this.assertCurrent()
        let payload: unknown = {}
        if (frame.data) { try { payload = JSON.parse(frame.data) } catch { throw new DoubaoError('豆包流式帧格式无效。', 'INVALID_RESPONSE', 502) } }
        const value = record(payload)
        if (frame.event !== 'STREAM_ERROR' && WORK_FRAME_EVENTS.has(frame.event ?? '')) progressObserved = true
        if (frame.event === 'FETCH_STREAM') {
          // The organizer delegated work to an async task (a sub-agent). Its
          // process and output live on a separate stream the main reply never
          // carries, so record the handoff instead of ending the turn.
          const taskId = string(value?.fetch_key)
          if (number(value?.fetch_type) === 2 && taskId) {
            if (handoffs.length >= MAX_ASYNC_TASKS) throw new DoubaoError('豆包子智能体任务数量超过本轮上限。', 'TASK_LIMIT', 502)
            if (!handoffs.some(task => task.taskId === taskId)) {
              handoffs.push({ taskId, appendScene: number(value?.append_scene) ?? 0, seq: 0, completed: false, depth: 0 })
            }
            options.onProgress?.()
          }
          return undefined
        }
        if (frame.event === 'SSE_ACK') {
          const query = Array.isArray(value?.query_list) ? record(value.query_list[0]) : undefined
          questionId = string(query?.question_id) ?? questionId
        }
        if (['SSE_ACK', 'FULL_MSG_NOTIFY', 'STREAM_MSG_NOTIFY'].includes(frame.event ?? '')) {
          const updated = conversationMetadata(conversation, value)
          if (updated && JSON.stringify(updated) !== JSON.stringify(conversation)) {
            conversation = updated; pendingConversation = structuredClone(updated)
            options.onProgress?.()
          }
        }
        if (frame.event === 'STREAM_ERROR') {
          const failure = workRequestFailure(this.upstream(number(value?.error_code ?? value?.code) ?? -1, string(value?.error_msg ?? value?.msg ?? value?.message), value))
          // Only this turn's progress counts. A cursor from a previous reply
          // does not make an initial server refusal an accepted generation.
          if (!progressObserved && !questionId && !outputSeen && !images.length && !handoff.calls.length) requestRejected = true
          throw failure
        }
        if (frame.event === 'SSE_ACK') {
          options.onProgress?.()
          const id = string(record(value?.ack_client_meta)?.conversation_id)
          return id ? { conversationId: id } : undefined
        }
        if (frame.event === 'SSE_REPLY_END') {
          // Non-final boundaries may precede more blocks in the same answer.
          if (number(value?.end_type) !== 3) return undefined
          options.onProgress?.(); ended = true; phase = 'draining'
          responseTimer.stop()
          // Each completed command leaves a bounded window for the next ACK.
          // Active handshakes remain bounded by the overall lifecycle and command count.
          scheduleIdleDrain()
          return undefined
        }
        if (frame.event === 'FULL_MSG_NOTIFY') {
          const updatedImages = imageUpdates(payload)
          if (updatedImages?.length) { phase = 'response'; visible = true; outputSeen = true; return { images: updatedImages } }
          return undefined
        }
        if (frame.event === 'STREAM_MSG_NOTIFY') {
          options.onProgress?.()
          const content = record(value?.content)
          const ext = record(content?.ext ?? record(value?.message)?.ext ?? value?.ext)
          if (string(ext?.expose_reason)?.includes('agent_err_real_answer')) throw new DoubaoError('豆包工作运行时未能完成本轮任务。', 'TASK_RUNTIME_UNAVAILABLE', 502)
          return handleContent(contentBlocks(content), frames, index)
        }
        if (frame.event === 'STREAM_CHUNK' || frame.event === 'CHUNK_DELTA') {
          options.onProgress?.()
          return handleContent(frame.event === 'STREAM_CHUNK' ? chunkContent(payload) : payload, frames, index)
        }
        return undefined
      }
      for (;;) {
        life.signal.throwIfAborted()
        const { value, done } = await reader.read()
        this.assertCurrent()
        if (interrupted?.kind === 'responder-error') throw interrupted.error
        if (interrupted?.kind === 'handoff') {
          // A completed transfer is a tool-call boundary, not a completed text reply.
          life.signal.throwIfAborted()
          yield { toolCalls: handoff.calls, handoff: true }
          return
        }
        diagnostics.receivedBytes += value?.byteLength ?? 0
        const decoded = decoder.decode(value, { stream: !done })
        if (jsonBody !== undefined) {
          // Refusal envelopes are objects. An SSE field such as trace_id can
          // start with the same byte as a JSON literal and span several reads.
          const part = jsonBody ? decoded : decoded.trimStart()
          if (!jsonBody && part && !part.startsWith('{')) jsonBody = undefined
          else {
            if (diagnostics.receivedBytes > 65_536) throw new DoubaoError('豆包响应超过大小限制。', 'INVALID_RESPONSE', 502)
            jsonBody += part
            if (!done) continue
            const failure = this.workEnvelopeFailure(jsonBody)
            requestRejected = true
            throw workRequestFailure(failure)
          }
        }
        let frames: DoubaoFrame[]
        try { frames = parser.push(decoded, done) }
        catch (error) {
          if (error instanceof FrameSizeError) throw new DoubaoError('豆包流式帧超过大小限制。', 'INVALID_RESPONSE', 502)
          throw error
        }
        for (const [index, frame] of frames.entries()) {
          // A consumer can cancel or time out while suspended at any yield,
          // including when the next frame is already in this same byte chunk.
          life.signal.throwIfAborted()
          const recognized = WORK_FRAME_EVENTS.has(frame.event ?? '')
          if (awaitingWorkFrame) {
            // Ignore preamble events even when batched with the first Work frame.
            if (!recognized) continue
            awaitingWorkFrame = false
            startResponder()
          }
          diagnostics.frameCount += 1
          if (recognized) diagnostics.recognizedFrames += 1
          if (frameEvents.length < 16) frameEvents.push(diagnosticEvent(frame.event))
          const result = handle(frame, frames, index)
          const event = result instanceof Promise ? await result : result
          if (event || pendingConversation) {
            // While the consumer holds a chunk we cannot observe queued frames.
            // The absolute deadline and caller cancellation still apply.
            consumerPaused = true
            responseTimer.pause(Boolean(event?.text || event?.reasoning || event?.images?.length))
            if (pendingConversation) { yield { ...event, conversation: pendingConversation }; pendingConversation = undefined }
            else if (event) yield event
            consumerPaused = false
            if (!commandActive && !life.signal.aborted) responseTimer.start(outputSeen)
          }
          if (ended) break
        }
        if (done && awaitingWorkFrame) throw new DoubaoError('豆包未返回预期的流式响应。', 'INVALID_RESPONSE', 502)
        if (done || ended) break
      }
      // The organizer and its sub-agents keep working after the main reply's
      // SSE_REPLY_END. Follow every handed-off stream so their progress and
      // output reach Harness instead of being lost with the finished reply.
      if (handoffs.length && !life.signal.aborted && !interactionState.asked) {
        phase = 'sub-agent'
        responseTimer.start(outputSeen)
        try {
          for (let index = 0; index < handoffs.length; index += 1) {
            if (interactionState.asked) break
            const task = handoffs[index]!
            if (task.completed) continue
            try { yield* followTask.call(this, task) }
            catch (error) {
              // A classified upstream refusal (risk, quota, auth, protocol)
              // still owns the turn; only unexpected failures become a task
              // stream error, and their text stays private.
              this.assertCurrent()
              life.signal.throwIfAborted()
              if (error instanceof DoubaoError) throw error
              task.error ??= error instanceof Error ? error.message : String(error)
            } finally { task.completed = true }
          }
        } finally { responseTimer.stop() }
        const failed = handoffs.find(task => task.error !== undefined)
        // Upstream text stays private: the task error is never echoed to the user.
        if (failed) throw new DoubaoError('豆包子智能体任务流中断，未收到完整结果。请稍后重试。', 'TASK_STREAM_CLOSED', 502)
      }
      streamDone = true
      life.signal.throwIfAborted()
      if (!ended && !handoff.calls.length) {
        if (responderError) throw responderError
        throw new DoubaoError('豆包响应流提前断开，未收到 SSE_REPLY_END，本轮未完成。', 'STREAM_CLOSED', 502)
      }
      await responder
      this.assertCurrent()
      life.signal.throwIfAborted()
      if (responderError) throw responderError
      if (handoff.calls.length) { yield { toolCalls: handoff.calls, handoff: true }; return }
      if (handoff.rejected && !handoff.calls.length) throw new DoubaoError(`豆包本地操作未执行：${handoff.rejected}`, 'LOCAL_EXECUTION_UNAVAILABLE', 422)
      if (!visible && !handoff.calls.length) throw new DoubaoError('豆包没有返回正文或可执行的 Harness 工具调用。', 'EMPTY_RESPONSE', 502)
      yield { done: true }
    } catch (error) {
      // A failed durable admission has not reached the transport. Keep its
      // storage/account error rather than relabeling it as a network failure.
      if (dispatchAdmissionFailed) throw error
      // Some task runtimes emit 710010702 between upload acceptance and complete.
      // Let the in-flight handshake settle, but never reinterpret risk/content errors.
      if (!life.signal.aborted && error instanceof DoubaoError && error.code === 'TASK_RUNTIME_UNAVAILABLE' && responder) {
        // No further model output is expected. Keep the ACK grace window
        // subject only to caller cancellation and the total request deadline.
        streamDone = true
        responseTimer.stop()
        let timer: ReturnType<typeof setTimeout> | undefined
        try {
          if (!commandActive) await Promise.race([responder, new Promise<void>(resolve => { timer = setTimeout(resolve, 1500) })])
          // Accepted commands may still be queued for upload/complete. Preserve
          // their handshake until completion, cancellation or the overall timeout.
          if (commandActive && !life.signal.aborted) await responder
          if (!life.signal.aborted && handoff.calls.length) { yield { toolCalls: handoff.calls, handoff: true }; return }
          if (responderError) error = responderError
        } finally { if (timer) clearTimeout(timer) }
      }
      this.assertCurrent()
      const deadline = life.timeout()
      // The total deadline can interrupt the error body, but the server
      // already rejected the generation. Caller cancellation still wins.
      if (deadline && refusedAtHeaders && error instanceof DoubaoError) throw withRiskDiagnostics(error)
      if (deadline || (error instanceof DoubaoError && error.code === 'TIMEOUT')) {
        const limitMs = deadline === 'first-response' ? limits.firstResponseSeconds * 1000
          : deadline === 'idle' ? limits.idleSeconds * 1000 : deadline === 'total' ? totalMs : 0
        throw new WorkTimeoutError(commandActive ? 'handoff' : phase, diagnostics, deadline ?? 'transport', limitMs)
      }
      throw withRiskDiagnostics(this.failure(error, life))
    }
    finally {
      // This also runs when the consumer returns early without aborting its signal.
      // Pending handoff recovery above settles before cancellation is considered.
      stopUpstreamTurn()
      life.signal.removeEventListener('abort', stopUpstreamTurn)
      streamDone = true
      responseTimer.stop()
      if (drainTimer) clearTimeout(drainTimer)
      life.signal.removeEventListener('abort', interruptRead)
      idleStop.abort()
      life.stop()
      cancelReader()
      // Give normal teardown the account lease, but a stuck cancellation
      // promise must not keep an already finished stream or its queue alive.
      if (readerCleanup) {
        let timer: NodeJS.Timeout | undefined
        try {
          await Promise.race([readerCleanup, new Promise<void>(resolve => {
            timer = setTimeout(resolve, WORK_CLEANUP_MS)
            timer.unref()
          })])
        } finally { clearTimeout(timer) }
      }
      reader?.releaseLock()
      await responder?.catch(() => {})
      // Do not release the caller's account lease while a bounded stop is still
      // running. Failure preserves the original result and pauses future starts.
      if (stopRequested) await stopRequested
      else if (dispatched && !requestRejected && !turnComplete()) uncertain()
      if (operationId !== undefined) {
        const outcome: WorkGenerationOutcome = requestRejected ? 'rejected' : turnComplete() ? 'completed' : stopConfirmed ? 'cancelled' : 'uncertain'
        try { this.generationLifecycle?.settled(operationId, outcome) }
        catch {
          // Preserve the caller's result while retaining the unfinished intent
          // and blocking further starts if its durable settlement cannot finish.
          uncertain()
        }
      }
      if (runtimeRoot) await rm(runtimeRoot, { recursive: true, force: true }).catch(() => {})
    }
  }
}
