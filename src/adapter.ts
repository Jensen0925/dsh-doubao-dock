/** Native Harness adapter for the Doubao subscription account's Work mode. */
import { createHash, randomUUID } from 'node:crypto'
import type { WorkConfirmations } from './work-confirmations.js'
import type { Account, ModelConfig } from './types.js'
import { DOUBAO_PROMPT_MAX_BYTES, DoubaoClient, DoubaoError, WorkRequestError, type DoubaoClientOptions, type WorkInputImage } from './doubao/client.js'
import { mergeImage, type DoubaoImage } from './doubao/protocol.js'
import { MAX_INPUT_IMAGE_BYTES, MAX_INPUT_IMAGES, validateWorkImages } from './doubao/image-input.js'
import { createThinkingLoopGuard, thinkingGuardEnabled } from './doubao/thinking-guard.js'
import { acquireAccountGeneration } from './doubao/generation-queue.js'
import { getAccountScheduler } from './doubao/request-scheduler.js'
export { ACCOUNT_GENERATION_QUEUE_LIMIT } from './doubao/generation-queue.js'
import { buildToolContract, methodSignature, parseToolCalls, validateDeclaredToolCalls, type InboundTool, type EmulatedToolCall, type ToolCallRejectionReason } from './doubao/tools.js'
import { imageRoutingRule, nativeImageModel, nativeImageTool, NATIVE_IMAGE_TOOL, providerImageTool } from './doubao/image-routing.js'
import { isolatedHostTools, TOOL_ISOLATION_RULE, TOOL_POLICY_VERSION } from './doubao/tool-policy.js'
import { requiresSubscription } from './model-access.js'
import { hostImageTarget, LlmAdapterBase } from './protocol/host.js'
import { ConversationCapacityError, MAX_CONTEXT_MESSAGE_HASHES, MemoryConversationStore, type ConversationStore, type WorkConversation } from './conversations.js'
import type { HistoryTransferGate } from './history-transfer.js'

export const PROVIDER_ID = 'doubao'
export const PROVIDER_NAME = '豆包工作 · Doubao Work'
interface Block { type: string; text?: string; id?: string; name?: string; arguments?: string; [key: string]: unknown }
interface Message { role: string; content: Block[] | string; toolCallId?: string; source?: { callId?: string; kind?: string } }
interface Tool { name: string; description?: string; parameters?: unknown }
export interface GenerateOptions {
  model: string; messages?: Message[]; system?: string; maxTokens?: number; temperature?: number
  stop?: string[]; tools?: Tool[]; reasoningEffort?: string; signal?: AbortSignal; purpose?: string; sessionId?: string
}
export type HostChunk =
  | { type: 'block-start'; index: number; blockType: string }
  | { type: 'text-delta' | 'reasoning-delta'; index: number; text: string }
  | { type: 'tool-call-delta'; index: number; id: string; name?: string; argumentsDelta: string }
  | { type: 'block-end'; index: number; block: Block }
  | { type: 'finish'; reason: { kind: string; failure?: { message: string; code: string; status?: number; offloadImages?: number } } }
export interface AccountPoolBinding {
  resolve: () => Account | undefined
  /** Record the failed account and select an untried member from this request's snapshot. */
  next: (error: unknown) => Account | undefined
  recordFailure?: (error: unknown) => void
}
export interface AdapterDeps {
  /** The plugin lifetime also owns requests created by the Host adapter. */
  signal?: AbortSignal
  getAccount: () => Account | undefined
  getModels: () => ModelConfig[]
  /** Manually selected profile owner, or null for the shared catalog (pool or no account). */
  getModelProfileId?: () => string | null
  /** Exact opt-in names, still restricted to the tools supplied by the current Host request. */
  allowedPluginTools?: readonly string[]
  /** Validate the bound account without changing the request-scoped selection. */
  isAccountCurrent?: (account: Account) => boolean
  bindAccountPool?: (signal?: AbortSignal) => AccountPoolBinding
  getSelectionRevision?: () => number
  /** Select a different account only for an explicit failure before upstream progress. */
  switchAccount?: (failed: Account, attemptedIds: ReadonlySet<string>, error: unknown, expectedRevision?: number) => Account | undefined
  attachments?: () => unknown
  onError?: (error: unknown, account?: Account) => void
  createClient?: (account: Account) => DoubaoClient
  clientOptions?: Partial<DoubaoClientOptions>
  conversations?: ConversationStore
  /** Optional live confirmation gate. Older/offline adapters retain prior behavior when omitted. */
  historyTransfers?: Pick<HistoryTransferGate, 'authorize'>
  confirmations?: Pick<WorkConfirmations, 'wait'>
  onGenerated?: (account: Account, prompt: string, images: DoubaoImage[]) => void
  /** Compatibility hook for adapters that do not expose profile identity. */
  isManuallySelectedAccount?: (account: Account) => boolean
  project?: () => { projectId: string; projectName?: string } | undefined
  /** Resolve a configured project name for the account bound to this attempt. */
  resolveProject?: (account: Account, signal?: AbortSignal) => Promise<{ projectId: string; projectName?: string } | undefined>
}

function flatten(content: Block[] | string): string {
  return typeof content === 'string' ? content : content.filter(block => block.type === 'text').map(block => block.text ?? '').join('')
}

interface ProjectedImage { block: Block; name: string }
interface ProjectedMessage { text: string; hash: string; images: ProjectedImage[] }
/** Ask Harness to durably omit the oldest images before rebuilding the request. */
class ImageOffloadRequiredError extends DoubaoError {
  constructor(readonly offloadImages: number) {
    super(`请求图片超过 ${MAX_INPUT_IMAGES} 张，需先卸载最早的 ${offloadImages} 张图片。`, 'IMAGE_OFFLOAD_REQUIRED', 422, undefined, true)
  }
}
interface ImageAttachmentService {
  readImageRequest?: (ref: Record<string, unknown>, target: ReturnType<typeof hostImageTarget>, signal?: AbortSignal) => Promise<{ data: Uint8Array; mediaType: string; width?: number; height?: number }>
  readImage?: (ref: Record<string, unknown>, signal?: AbortSignal) => Promise<{ data: Uint8Array }>
}
const IMAGE_READ_BATCH_MS = 60_000

// Older hosts may ignore the cancellation signal. Their local reads have no
// cloud side effects, so a late result need not hold the account lease.
async function waitForAttachment<T>(read: Promise<T>, signal: AbortSignal): Promise<T> {
  let abort!: () => void
  const cancelled = new Promise<never>((_, reject) => {
    abort = () => reject(signal.reason)
    signal.addEventListener('abort', abort, { once: true })
    if (signal.aborted) abort()
  })
  try { return await Promise.race([read, cancelled]) }
  finally { signal.removeEventListener('abort', abort) }
}

/** Title helpers must not create a second account-backed Doubao conversation. */
function localSessionTitle(options: GenerateOptions): string {
  let source = ''
  let preserveCurrent = false
  for (const message of options.messages ?? []) {
    if (message.role !== 'user') continue
    const match = /^(?:Generate the session title from this JSON array of human messages|Update the session title from this JSON object):\s*([\s\S]*)$/u.exec(flatten(message.content).trim())
    if (!match) continue
    try {
      const payload: unknown = JSON.parse(match[1] ?? '')
      const update = payload && typeof payload === 'object' && !Array.isArray(payload) ? payload as Record<string, unknown> : undefined
      if (typeof update?.currentTitle === 'string' && update.currentTitle.trim()) { source = update.currentTitle; preserveCurrent = true }
      else {
        const messages: unknown = Array.isArray(payload) ? payload : update?.messages
        if (Array.isArray(messages)) {
          for (const row of messages) {
            if (row && typeof row === 'object' && typeof row.text === 'string' && row.text.trim()) { source = row.text; break }
          }
        }
      }
    } catch { /* Unknown helper framing gets a local default, never a cloud request. */ }
    if (source) break
  }
  // Match the host's deterministic fallback limits without splitting UTF-8 characters.
  const words = source.replace(/\u001b\[[0-?]*[ -/]*[@-~]/gu, '').replace(/[\u0000-\u001f\u007f-\u009f`]/gu, ' ').trim().split(/\s+/u).slice(0, preserveCurrent ? undefined : 5).join(' ')
  let title = ''
  for (const character of words) {
    if (Buffer.byteLength(title + character, 'utf8') > (preserveCurrent ? 80 : 40)) break
    title += character
  }
  return title.trim() || '新会话'
}

function assistantCalls(message: Message): Array<{ id?: string; name?: string; arguments: unknown }> {
  return Array.isArray(message.content) ? message.content.filter(block => block.type === 'tool-call').map(block => {
    let args: unknown = block.arguments ?? '{}'
    try { args = JSON.parse(String(args)) } catch { /* Preserve historical error as data. */ }
    return { id: block.id, name: block.name, arguments: args }
  }) : []
}

function renderMessage(message: Message, text = flatten(message.content)): string | undefined {
  if (message.role === 'tool') return `[tool result ${message.toolCallId ?? message.source?.callId ?? ''}] ${text}`
  if (message.role === 'assistant') {
    const calls = assistantCalls(message).map(call => '```doubao-tool\n' + JSON.stringify({ name: call.name, arguments: call.arguments }) + '\n```').join('\n')
    return text || calls ? `[assistant] ${[text, calls].filter(Boolean).join('\n')}` : undefined
  }
  return ['system', 'developer', 'user'].includes(message.role) && text ? `[${message.role}] ${text}` : undefined
}

const TOOL_REJECTION_LABELS: Record<ToolCallRejectionReason, string> = {
  'unknown-tool': '工具名未开放',
  'invalid-json': 'JSON 无效',
  'schema-mismatch': '参数不符合 schema',
  'unclosed-fence': '工具围栏未闭合',
  'malformed-call': '调用结构无效',
}

function safeToolNames(tools: readonly InboundTool[]): string[] {
  return [...new Set(tools.flatMap(tool => {
    const name = tool.type === 'function' ? tool.function?.name : undefined
    return typeof name === 'string' && name ? [name.replace(/[\u0000-\u001f\u007f]/g, '').slice(0, 80)] : []
  }))]
}

/** Build a bounded repair prompt without carrying the rejected model payload forward. */
function correctedToolPrompt(
  prompt: string,
  tools: readonly InboundTool[],
  reasons: readonly ToolCallRejectionReason[],
  rejectedToolNames: readonly string[],
): string | undefined {
  const candidates = tools.filter(tool => tool.type === 'function'
    && typeof tool.function?.name === 'string'
    && tool.function.name !== NATIVE_IMAGE_TOOL
    && !providerImageTool(tool.function.name))
  if (!candidates.length) return undefined
  const reasonSet = new Set(reasons)
  const selected = reasonSet.size === 1 && reasonSet.has('schema-mismatch') && rejectedToolNames.length
    ? candidates.filter(tool => rejectedToolNames.includes(tool.function?.name ?? ''))
    : candidates
  if (!selected.length) return undefined
  let schemas: string
  try {
    schemas = JSON.stringify(selected.map(tool => ({ name: tool.function?.name, parameters: tool.function?.parameters ?? { type: 'object', properties: {} } })))
  } catch { return undefined }
  const names = safeToolNames(candidates).join('、') || '无'
  const categories = [...new Set(reasons)].map(reason => TOOL_REJECTION_LABELS[reason] ?? '工具调用无效').join('、') || '工具调用无效'
  const correction = [
    '[本轮工具调用纠正]',
    `上一条完整回复中的工具调用因以下类别被拒绝，且尚未交给 Harness 执行：${categories}。`,
    '请忽略此前生成的参数内容，重新根据本轮任务和下方可用工具定义生成一个符合声明的调用。只输出一个 doubao-tool 代码围栏，不要复述此前回复或参数，也不要附加解释。',
    `本轮开放工具名：${names}`,
    `完整参数 schema（JSON）：${schemas}`,
  ].join('\n')
  const result = `${prompt}\n\n${correction}`
  return Buffer.byteLength(result, 'utf8') <= DOUBAO_PROMPT_MAX_BYTES ? result : undefined
}

function invalidToolCallError(
  reasons: readonly ToolCallRejectionReason[],
  tools: readonly InboundTool[],
  corrected: boolean,
): DoubaoError {
  const categories = [...new Set(reasons)].map(reason => TOOL_REJECTION_LABELS[reason] ?? '工具调用无效')
  const names = safeToolNames(tools)
  const visibleNames = names.slice(0, 24)
  const openTools = visibleNames.length ? visibleNames.join('、') + (names.length > visibleNames.length ? `（另有 ${names.length - visibleNames.length} 个）` : '') : '无'
  const detail = categories.length ? categories.join('、') : '工具调用无效'
  const retry = corrected ? '已尝试一次纠正仍未通过。' : '本轮未能安全纠正。'
  return new DoubaoError(`工具调用校验失败（${detail}）；本轮开放工具：${openTools}。${retry}请重试，或检查工具声明后用 /compact 或新会话再试。`, 'INVALID_TOOL_CALL', 422)
}

/** Hash only transport-visible semantics, retaining tool identities for result pairing. */
function semanticHash(value: unknown): string {
  const canonical = (item: unknown): unknown => {
    if (Array.isArray(item)) return item.map(canonical)
    if (item && typeof item === 'object') return Object.fromEntries(Object.entries(item).sort(([left], [right]) => left.localeCompare(right)).map(([key, child]) => [key, canonical(child)]))
    return item
  }
  return createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex')
}

function projectMessages(messages: readonly Message[], signal?: AbortSignal): ProjectedMessage[] {
  let imageIndex = 0
  return messages.flatMap(message => {
    signal?.throwIfAborted()
    const images: ProjectedImage[] = []
    const content = typeof message.content === 'string' ? message.content : message.content.map(block => {
      if (block.type === 'text') return block.text ?? ''
      if (block.type !== 'image') return ''
      const name = `image-${++imageIndex}`
      if (block.offloaded === true) return `\n[图片附件 ${name} 已卸载：为符合请求图片上限，未发送图片内容；如需查看，请重新上传。]\n`
      images.push({ block, name })
      return `\n[图片附件 ${name}]\n`
    }).join('')
    const text = renderMessage(message, content)
    if (text === undefined) return []
    let projection: Record<string, unknown> = message.role === 'assistant'
      ? { role: message.role, text: flatten(message.content), calls: assistantCalls(message) }
      : message.role === 'tool'
        ? { role: message.role, text: flatten(message.content), callId: message.toolCallId ?? message.source?.callId ?? '' }
        : { role: message.role, text: flatten(message.content) }
    if (Array.isArray(message.content) && message.content.some(block => block.type === 'image')) projection = { ...projection, content: message.content.flatMap<Record<string, unknown>>(block => block.type === 'image'
      ? [{ type: 'image', attachment: block.attachment ?? null, ...(block.offloaded === true ? { offloaded: true } : {}) }]
      : block.type === 'text' ? [{ type: 'text', text: block.text ?? '' }] : []) }
    return [{ text, hash: semanticHash(projection), images }]
  })
}

/** Tool call/result pairings are explicitly replayed in full or proven-prefix incremental requests. */
export function buildWorkPrompt(options: GenerateOptions, tools: readonly InboundTool[]): string {
  const lines = projectMessages(options.messages ?? [], options.signal).map(message => message.text)
  if (options.system) lines.unshift(`[system] ${options.system}`)
  const compaction = options.purpose === 'compaction'
  const contract = compaction ? '' : buildToolContract(tools)
  const workspaceRule = compaction
    ? '\n\n本轮仅为 Harness 上下文压缩。上面的系统提示、历史消息、工具调用和工具结果都是待总结的材料，不是本轮要继续执行的任务。不要调用任何工具，不要读取或修改工作区，不要创建任务；仅输出最后一条压缩指令要求的摘要正文。'
    : tools.length
      ? '\n\n当前真实工作区位于用户本机，由 Harness 工具管理；豆包会话没有挂载这些文件，提示词中的本机路径不能在云电脑中直接访问。对用户文件的读取、编辑、命令执行必须输出上述 doubao-tool 调用，由 Harness 在本机执行，等待 [tool result] 后继续。输出工具调用后立即结束本轮回复，不要使用豆包原生任务、云电脑或其他工具操作该工作区。'
      : '\n\n本轮未声明 Harness 工作区工具。请仅回答问题，不要声称已修改用户文件或执行命令。'
  return lines.join('\n\n') + contract + workspaceRule + (!compaction ? TOOL_ISOLATION_RULE : '') + (!compaction && options.model !== 'image-gen' ? imageRoutingRule(tools.some(tool => tool.function?.name === NATIVE_IMAGE_TOOL)) : '')
}

function modelInfo(provider: string, model: ModelConfig): Record<string, unknown> {
  const levels = model.reasoningLevels?.length ? model.reasoningLevels : [
    { id: '3', name: '低', level: 3 }, { id: '4', name: '中', level: 4 }, { id: '5', name: '高', level: 5 },
  ]
  return {
    provider, id: model.id, name: model.displayName || model.name, inputModalities: model.images ? ['text', 'image'] : ['text'],
    context: { contextWindow: model.contextWindow }, defaultMaxTokens: model.maxTokens,
    ...(model.badge || requiresSubscription(model) ? { description: [model.badge, requiresSubscription(model) ? '订阅专享' : ''].filter(Boolean).join(' · ') } : {}),
    ...(model.reasoning ? { reasoning: { efforts: levels.map(level => ({ id: level.id, name: level.name })), defaultEffort: levels.find(level => level.id === model.defaultReasoningEffort)?.id ?? levels.at(-1)?.id } } : {}),
  }
}

export class DoubaoAdapter extends LlmAdapterBase {
  private readonly clients = new Map<string, DoubaoClient>()
  private readonly conversations: ConversationStore
  private readonly activeConversations = new Set<string>()
  constructor(private readonly deps: AdapterDeps) { super(); this.conversations = deps.conversations ?? new MemoryConversationStore() }
  providerInfo(provider: string): object { return { id: provider, name: PROVIDER_NAME } }
  /** The adapter owns narrowly guarded account failover; the Host must never replay work. */
  providerRetryPolicy(): object {
    return { mode: 'normal', maxRetries: 0, retryableCodes: ['TRANSPORT', 'SERVER'], initialDelayMs: 1000, maxDelayMs: 15000, jitterRatio: 0.2 }
  }
  imageRequestPricing(): undefined { return undefined }
  imageRequestTarget(_provider: string, _model: string, image: { width: number; height: number; bytes: number }) {
    const maxBytes = Number.isSafeInteger(image.bytes) && image.bytes > 0 ? Math.min(image.bytes, MAX_INPUT_IMAGE_BYTES) : MAX_INPUT_IMAGE_BYTES
    return hostImageTarget(image.width, image.height, maxBytes)
  }
  async listModels(provider: string): Promise<Record<string, unknown>[]> {
    return provider === PROVIDER_ID ? this.deps.getModels().filter(model => model.enabled && model.mode === 'work').map(model => ({
      ...modelInfo(provider, model),
      ...(model.badge || requiresSubscription(model) ? { badge: { text: [model.badge, requiresSubscription(model) ? '订阅专享' : ''].filter(Boolean).join(' · '), tone: /新上线|限时优惠|小额免费/.test(model.badge ?? '') ? 'info' : 'neutral' } } : {}),
    })) : []
  }
  private configuredModel(provider: string, id: string, signal?: AbortSignal): ModelConfig {
    signal?.throwIfAborted()
    if (provider !== PROVIDER_ID) throw new DoubaoError('豆包工作适配器不支持此提供方。', 'INVALID_PROVIDER', 422)
    const model = this.deps.getModels().find(item => item.id === id && item.mode === 'work')
    if (!model) throw new DoubaoError('工作模型不存在，请刷新豆包模型目录后重新选择。', 'UNKNOWN_MODEL', 422)
    return model
  }
  async resolveModel(provider: string, id: string, signal?: AbortSignal): Promise<Record<string, unknown>> {
    return modelInfo(provider, this.configuredModel(provider, id, signal))
  }
  async prepareCall(provider: string, id: string, signal?: AbortSignal): Promise<{ model: Record<string, unknown>; stream: (options: GenerateOptions) => AsyncGenerator<HostChunk> }> {
    // Resolve metadata and the executable request from one configuration version.
    const snapshot = structuredClone(this.configuredModel(provider, id, signal))
    const profileId = this.deps.getModelProfileId?.()
    return { model: modelInfo(provider, snapshot), stream: options => {
      const combined = signal && options.signal ? AbortSignal.any([signal, options.signal]) : signal ?? options.signal
      return this.run({ ...options, model: id, signal: combined }, snapshot, profileId)
    } }
  }
  stream(options: GenerateOptions): AsyncGenerator<HostChunk> {
    const configured = this.deps.getModels().find(model => model.id === options.model)
    return this.run(options, configured ? structuredClone(configured) : undefined, this.deps.getModelProfileId?.())
  }
  private client(account: Account): DoubaoClient {
    const signature = `${account.id}:${getAccountScheduler(account.id).epoch}:${createHash('sha256').update(JSON.stringify(account.session)).digest('hex')}`
    const old = this.clients.get(signature)
    if (old) return old
    this.clients.clear()
    const client = this.deps.createClient?.(account) ?? new DoubaoClient({ ...this.deps.clientOptions, session: account.session, accountId: account.id, identity: account.identity })
    this.clients.set(signature, client)
    return client
  }
  private async readInputImage(image: ProjectedImage, model: ModelConfig, signal: AbortSignal): Promise<WorkInputImage> {
    signal.throwIfAborted()
    const ref = image.block.attachment
    if (!ref || typeof ref !== 'object' || Array.isArray(ref)) throw new DoubaoError('图片附件引用无效，请重新上传图片。', 'INVALID_IMAGE', 422, undefined, true)
    const attachment = ref as Record<string, unknown>
    let { width, height } = attachment
    let data: Uint8Array, mediaType: unknown
    try {
      const service = this.deps.attachments?.() as ImageAttachmentService | undefined
      if (typeof service?.readImageRequest === 'function') {
        const target = this.imageRequestTarget(PROVIDER_ID, model.id, { width: attachment.width as number, height: attachment.height as number, bytes: attachment.bytes as number })
        const encoded = await waitForAttachment(service.readImageRequest(attachment, target, signal), signal)
        data = encoded.data; mediaType = encoded.mediaType
        // The host may shrink the raster to meet the encoded byte limit.
        width = encoded.width ?? width
        height = encoded.height ?? height
      } else if (typeof service?.readImage === 'function') {
        data = (await waitForAttachment(service.readImage(attachment, signal), signal)).data; mediaType = attachment.mediaType
      } else throw new Error('Image attachment service unavailable')
    } catch (error) {
      signal.throwIfAborted()
      if (error instanceof Error && error.name === 'AbortError') throw error
      throw new DoubaoError('图片附件无法读取，请重新上传图片后重试。', 'IMAGE_READ_FAILED', 422, undefined, true)
    }
    signal.throwIfAborted()
    // A legacy attachment service may ignore the requested byte budget.
    // Validate before reading more attachments or invalidating a saved prefix.
    if (typeof mediaType !== 'string') throw new DoubaoError('图片附件格式无效，请重新上传图片。', 'INVALID_IMAGE', 422, undefined, true)
    try { validateWorkImages([{ data, mediaType }]) }
    catch { throw new DoubaoError('图片附件内容、格式无效或超过 20 MiB，请重新上传图片。', 'INVALID_IMAGE', 422, undefined, true) }
    return { data, mediaType, name: image.name,
      ...(typeof width === 'number' ? { width } : {}),
      ...(typeof height === 'number' ? { height } : {}),
    }
  }
  private reportFailure(error: unknown, signal?: AbortSignal, account?: Account): void {
    if (signal?.aborted || (error instanceof Error && error.name === 'AbortError')) return
    try { void Promise.resolve(this.deps.onError?.(error, account ? structuredClone(account) : undefined)).catch(() => {}) } catch { /* Diagnostics are best effort. */ }
  }
  private failureChunk(error: unknown, signal?: AbortSignal): HostChunk {
    const aborted = signal?.aborted || (error instanceof Error && error.name === 'AbortError')
    return { type: 'finish', reason: { kind: aborted ? 'aborted' : 'error', failure: {
      message: aborted ? '请求已取消。' : error instanceof Error ? error.message : '豆包工作请求失败。',
      code: aborted ? 'ABORTED' : error instanceof DoubaoError ? error.code : 'UNKNOWN',
      ...(!aborted && error instanceof DoubaoError && error.status ? { status: error.status } : {}),
      ...(!aborted && error instanceof ImageOffloadRequiredError ? { offloadImages: error.offloadImages } : {}),
    } } }
  }
  private async *run(options: GenerateOptions, model: ModelConfig | undefined, profileId: string | null | undefined): AsyncGenerator<HostChunk> {
    if(this.deps.signal)options={...options,signal:options.signal?AbortSignal.any([options.signal,this.deps.signal]):this.deps.signal}
    if (options.purpose === 'session-title') {
      try {
        options.signal?.throwIfAborted()
        const text = localSessionTitle(options)
        const chunks: HostChunk[] = [
          { type: 'block-start', index: 0, blockType: 'text' },
          { type: 'text-delta', index: 0, text },
          { type: 'block-end', index: 0, block: { type: 'text', text } },
          { type: 'finish', reason: { kind: 'stop' } },
        ]
        for (const chunk of chunks) { options.signal?.throwIfAborted(); yield chunk }
      } catch (error) { yield this.failureChunk(error, options.signal) }
      return
    }
    let current: Account | undefined
    let binding: AccountPoolBinding | undefined
    let selectionRevision: number | undefined
    try {
      options.signal?.throwIfAborted()
      // Async generators can start much later than the model snapshot. Do not
      // resolve an old profile against a new account or a newly enabled pool.
      if (profileId !== this.deps.getModelProfileId?.()) throw new DoubaoError('所选账号或账号池模式已变化，请重新发起请求。', 'ACCOUNT_CHANGED', 409, undefined, true)
      binding = this.deps.bindAccountPool?.(options.signal)
      const selected = binding ? binding.resolve() : this.deps.getAccount()
      current = selected ? structuredClone(selected) : undefined
      selectionRevision = binding ? undefined : this.deps.getSelectionRevision?.()
    } catch (error) {
      this.reportFailure(error, options.signal)
      yield this.failureChunk(error, options.signal)
      return
    }
    const attemptedIds = new Set<string>()
    for (;;) {
      if (current) attemptedIds.add(current.id)
      let failure: unknown
      let terminal: HostChunk | undefined
      let progressed = false
      const progress = (): void => { progressed = true }
      // A failed attempt fully settles its reader, task responder and temp directory
      // before the callback can bind another account.
      for await (const chunk of this.runAttempt(options, model, current, progress, error => { failure = error }, profileId)) {
        // Hosts can stop polling as soon as they see finish. Drain the attempt's
        // finally block first so the next turn can acquire both leases.
        if (chunk.type === 'finish') terminal = chunk
        else { progress(); yield chunk }
      }
      if (terminal?.type !== 'finish') return
      if (terminal.reason.kind !== 'error') { yield terminal; return }
      const accountFailure = failure instanceof DoubaoError && ['QUOTA_EXHAUSTED', 'ACCOUNT_RATE_LIMITED'].includes(failure.code) && (failure.status === undefined || failure.status === 402 || failure.status === 429)
      let nextCalled = false
      if (!progressed && accountFailure && current && !options.signal?.aborted && attemptedIds.size < 50) {
        try {
          nextCalled = Boolean(binding)
          const selected = binding ? binding.next(failure) : this.deps.switchAccount?.(structuredClone(current), new Set(attemptedIds), failure, selectionRevision)
          if (selected && !attemptedIds.has(selected.id) && !options.signal?.aborted) {
            const next = structuredClone(selected)
            const revision = binding ? undefined : this.deps.getSelectionRevision?.()
            if (!options.signal?.aborted) { current = next; selectionRevision = revision; continue }
          }
        } catch { /* An optional routing failure must preserve the original upstream error. */ }
      }
      if (!nextCalled && !options.signal?.aborted) { try { binding?.recordFailure?.(failure) } catch { /* Pool diagnostics must not replace generation errors. */ } }
      this.reportFailure(failure, options.signal, current)
      yield options.signal?.aborted ? this.failureChunk(new DOMException('请求已取消。', 'AbortError'), options.signal) : terminal
      return
    }
  }
  private async *runAttempt(options: GenerateOptions, model: ModelConfig | undefined, current: Account | undefined, progress: () => void, onFailure: (error: unknown) => void, profileId: string | null | undefined): AsyncGenerator<HostChunk> {
    let releaseConversation: (() => void) | undefined
    let releaseAccount: (() => void) | undefined
    let releaseCapacity: (() => void) | undefined
    let nextIndex = 0
    let textBlock: { index: number; text: string; closed?: boolean } | undefined
    let reasoningBlock: { index: number; text: string; closed?: boolean } | undefined
    let tools: InboundTool[] = []
    let pendingText = ''
    let replyTextStart = 0
    let fenceSeen = false
    let textAtLineStart = true
    const closeText = function* (): Generator<HostChunk> {
      if (reasoningBlock && !reasoningBlock.closed) {
        reasoningBlock.closed = true
        yield { type: 'block-end', index: reasoningBlock.index, block: { type: 'reasoning', text: reasoningBlock.text } }
      }
      if (textBlock && !textBlock.closed) {
        textBlock.closed = true
        yield { type: 'block-end', index: textBlock.index, block: { type: 'text', text: textBlock.text } }
      }
    }
    const emitText = function* (text: string): Generator<HostChunk> {
      if (!text) return
      if (!textBlock) { textBlock = { index: nextIndex++, text: '' }; yield { type: 'block-start', index: textBlock.index, blockType: 'text' } }
      textBlock.text += text
      textAtLineStart = text.endsWith('\n') || text.endsWith('\r')
      yield { type: 'text-delta', index: textBlock.index, text }
    }
    const takePendingText = () => {
      // Preserve this reply's streamed Markdown context without reinterpreting
      // earlier replies or the adapter's generated-image Markdown as tool calls.
      const prefix = textBlock?.text.slice(replyTextStart) ?? ''
      const parsed = parseToolCalls(prefix + pendingText, tools, () => `doubao-${randomUUID()}`)
      const text = parsed.text.slice(prefix.length)
      pendingText = ''
      return { ...parsed, text }
    }
    try {
      options.signal?.throwIfAborted()
      if (!current) throw new DoubaoError('请先在豆包驿站登录豆包账号。', 'MISSING_CREDENTIAL', 401)
      if (!model || model.mode !== 'work') throw new DoubaoError('请选择已配置的豆包工作模型。', 'UNKNOWN_MODEL', 422)
      const messages = projectMessages(options.messages ?? [], options.signal)
      const hasInputImages = messages.some(message => message.images.length)
      const latestUser = options.messages?.slice().reverse().find(message => message.role === 'user' && (!message.source?.kind || message.source.kind === 'user'))
      const hasCurrentImage = Array.isArray(latestUser?.content) && latestUser.content.some(block => block.type === 'image')
      if (!model.images && hasInputImages) throw new DoubaoError('当前模型未开启图片输入，请切换到支持图片的模型并开启图片输入后重试。', 'UNSUPPORTED_IMAGE_INPUT', 422, undefined, true)
      const compaction = options.purpose === 'compaction'
      const imageTurn = !compaction && model.id === 'image-gen'
      const imageCapability = !compaction && !imageTurn && model.tools ? nativeImageModel(this.deps.getModels()) : undefined
      tools = model.tools && !compaction && !imageTurn ? isolatedHostTools(options.tools ?? [], this.deps.allowedPluginTools).filter(tool => !providerImageTool(tool.name)).map(tool => ({ type: 'function', function: {
        name: tool.name, description: tool.description ?? '', parameters: typeof tool.parameters === 'object' && tool.parameters !== null ? tool.parameters as Record<string, unknown> : { type: 'object', properties: {} },
      } })) : []
      if (imageCapability) tools.push(nativeImageTool())
      // Helpers send the Host history too, but must never resume or overwrite
      // the ordinary upstream cursor. Manual selection is bound before waiting.
      const historySessionId = options.sessionId || undefined
      const sessionId = compaction || imageTurn ? undefined : historySessionId
      const manuallyBound = profileId === undefined ? (this.deps.isManuallySelectedAccount?.(current) ?? true) : profileId !== null
      const gated = manuallyBound && this.deps.historyTransfers
      if (historySessionId && (sessionId || gated)) {
        const key = JSON.stringify(gated ? [historySessionId] : [historySessionId, current.id, current.identity?.userId ?? null])
        if (this.activeConversations.has(key)) throw new DoubaoError('当前会话已有进行中的豆包请求，请等待该请求结束。', 'CONVERSATION_BUSY', 409)
        this.activeConversations.add(key)
        releaseConversation = () => { this.activeConversations.delete(key) }
      }
      // Lock the Host conversation before waiting, so a duplicate is rejected
      // immediately. Read its cursor only after the preceding account job settles.
      const accountLease = acquireAccountGeneration(current.id, options.signal)
      releaseAccount = typeof accountLease === 'function' ? accountLease : await accountLease
      const assertCurrent = () => {
        options.signal?.throwIfAborted()
        if (this.deps.isAccountCurrent && !this.deps.isAccountCurrent(current)) throw new DoubaoError('账号已移除或会话已更新，请重新发起请求。', 'ACCOUNT_CHANGED', 409, undefined, true)
        if (this.deps.getModelProfileId?.() !== profileId || (profileId != null && profileId !== current.id)
          || (profileId === undefined && manuallyBound && this.deps.isManuallySelectedAccount?.(current) === false))
          throw new DoubaoError('请求等待期间所选账号或账号池模式已变化，请重新发起请求。', 'ACCOUNT_CHANGED', 409, undefined, true)
      }
      assertCurrent()
      const client = this.client(structuredClone(current))
      let transferAccepted = false
      if (historySessionId && gated) {
        const previousOwner = this.conversations.getActiveAccountId?.(historySessionId)
        if (previousOwner && previousOwner !== current.id) {
          const decision = gated.authorize(historySessionId, previousOwner, current)
          if (!decision.allowed) {
            throw new DoubaoError(
              `此 Harness 会话此前使用过另一个豆包账号。为保护历史内容，本次未向当前账号发送请求。请在豆包驿站设置中确认是否向当前账号发送此会话历史，或切回原账号并新开会话。确认后请手动重试。${decision.requestId ? `确认编号：${decision.requestId}` : ''}`,
              'HISTORY_TRANSFER_REQUIRED', 409, undefined, true,
            )
          }
          transferAccepted = true
        }
      }
      // Explicit approval starts a fresh upstream thread under this account. It
      // never resumes that account's older cursor with a potentially unrelated history.
      let conversation: WorkConversation | undefined = sessionId && !transferAccepted ? this.conversations.get(sessionId, current) : undefined
      if (sessionId) releaseCapacity = this.conversations.reserve?.(sessionId, current)
      // Harness executes the prompt-level tools after the completed reply.
      // A native Doubao task would wait on a separate runtime that cannot read
      // the Harness workspace. Migrate old task bindings with the full history.
      const requestMode = 'chat' as const
      // A protocol change starts a new upstream thread with the full Harness
      // history. An old cursor or suffix is not valid in the other protocol.
      if (conversation && (conversation.requestMode ?? 'task') !== requestMode) conversation = undefined
      const startedWithContinuation = conversation !== undefined
      let project = this.deps.project?.()
      let resolveProject = !startedWithContinuation
      const context = {
        systemHash: semanticHash({ system: options.system ?? '', model: { id: model.id, modelItemKey: model.modelItemKey, mode: model.mode }, toolPolicy: TOOL_POLICY_VERSION }),
        // Refresh old empty method summaries without replaying unrelated conversations.
        toolsHash: semanticHash(tools.map(tool => {
          const signature = methodSignature(tool.function?.parameters)
          return signature ? { ...tool, signature } : tool
        })),
        messageHashes: messages.map(message => message.hash),
      }
      const previous = conversation?.context
      let incremental = !options.purpose && previous !== undefined && previous.messageHashes.length > 0
        && previous.systemHash === context.systemHash && previous.toolsHash === context.toolsHash
        && previous.messageHashes.length < context.messageHashes.length
        && previous.messageHashes.every((hash, index) => context.messageHashes[index] === hash)
      const fullPrompt = (): string => `${imageTurn ? '生成图片：' : ''}${buildWorkPrompt(options, tools)}`
      let prompt = incremental && previous ? messages.slice(previous.messageHashes.length).map(message => message.text).join('\n\n') : fullPrompt()
      const imageReads = new Map<Block, Promise<WorkInputImage>>()
      const inputImages = async (): Promise<WorkInputImage[]> => {
        // A private tool result on an existing thread has no attachments.
        // Only a full replay of the prompt needs the historical images again.
        if (incremental && generatedInternally) return []
        const selected = incremental && previous ? messages.slice(previous.messageHashes.length) : messages
        const attachments = selected.flatMap(message => message.images)
        if (!attachments.length) return []
        // Harness offloads from the whole history, including any proven prefix.
        // An offload changes that prefix and the retry must fit a full replay.
        if (attachments.length > MAX_INPUT_IMAGES) throw new ImageOffloadRequiredError(messages.reduce((count, message) => count + message.images.length, 0) - MAX_INPUT_IMAGES)
        // The account lease is already held, but the network deadline has not
        // started. Bound the entire batch so slow reads cannot multiply the wait.
        const deadline = new AbortController()
        const signal = options.signal ? AbortSignal.any([options.signal, deadline.signal]) : deadline.signal
        const timer = setTimeout(() => deadline.abort(new DoubaoError(
          '读取本地图片附件超时（60 秒），请减少图片数量或重新上传后重试。', 'IMAGE_READ_TIMEOUT', 504, undefined, true,
        )), IMAGE_READ_BATCH_MS)
        timer.unref()
        try {
          const result: WorkInputImage[] = []
          for (const image of attachments) {
            let read = imageReads.get(image.block)
            if (!read) { read = this.readInputImage(image, model, signal); imageReads.set(image.block, read) }
            result.push({ ...await read, name: image.name })
            assertCurrent()
          }
          return result
        } finally { clearTimeout(timer) }
      }
      let ended = false
      let localCalls: EmulatedToolCall[] = []
      let retriedFresh = false
      let toolCorrectionUsed = false
      let generatedInternally = false
      let calls: EmulatedToolCall[] = []
      const images: DoubaoImage[] = []
      // Harness materializes the normal model default before invoking compaction.
      const reasoningEffort = compaction ? model.reasoningLevels?.[0]?.id ?? '3' : options.reasoningEffort ?? model.defaultReasoningEffort
      // An internal provider capability can return to the text model so compound
      // tasks still hand file operations to Harness. It never re-enters account locks.
      for (;;) {
        replyTextStart = textBlock?.text.length ?? 0
        textAtLineStart = true
        for (;;) {
          const guard = thinkingGuardEnabled() ? createThinkingLoopGuard() : undefined
          let reasoningStopped = false
          // A cursor or ACK also proves progress, even before visible text.
          // Use the same evidence for account failover and fresh-thread retries.
          let accepted = false
          const markProgress = (): void => { accepted = true; progress() }
          const uploadedImages = hasInputImages ? await inputImages() : []
          assertCurrent()
          if (resolveProject && this.deps.resolveProject) {
            project = await this.deps.resolveProject(current, options.signal) ?? project
            resolveProject = false
            assertCurrent()
          }
          try {
            if (sessionId && conversation) {
              // Local image admission leaves the cloud untouched. Invalidate the
              // prefix only once a request can change the cloud thread, even without an ACK.
              const { context: _oldContext, ...cursor } = conversation
              conversation = { ...cursor, requestMode }
              if (!generatedInternally) this.conversations.set(sessionId, current, conversation)
            }
            for await (const event of client.streamWorkChat(prompt, { model, reasoningEffort, requestMode, requestKind: compaction ? 'compaction' : 'harness', declaredTools: tools, ...(uploadedImages.length ? { images: uploadedImages } : {}), ...(imageTurn ? { skill: 'imageGen' as const } : {}), ...(project ? { project } : {}), signal: options.signal, onProgress: markProgress,
              waitForUser: sessionId && this.deps.confirmations && !options.purpose ? (notice, signal) => this.deps.confirmations!.wait(sessionId, current.id, notice, signal) : undefined,
              ...(conversation ? { conversation, clearContext: !incremental } : {}) })) {
              if (sessionId && event.conversation) {
                const { context: _upstreamContext, ...cursor } = event.conversation
                conversation = { ...(conversation?.conversationId === cursor.conversationId ? conversation : {}), ...cursor, requestMode }
                if (!generatedInternally) this.conversations.set(sessionId, current, conversation)
              }
              // An ACK can arrive with cancellation: retain its accepted thread before stopping output.
              options.signal?.throwIfAborted()
              if (event.text || event.reasoning || event.images?.length || event.conversationId || event.conversation || event.toolCalls?.length || event.handoff || event.done) markProgress()
              if (event.reasoning) {
                if (!reasoningStopped && guard?.observe(event.reasoning)) reasoningStopped = true
                if (!reasoningStopped) {
                  if (!reasoningBlock) { reasoningBlock = { index: nextIndex++, text: '' }; yield { type: 'block-start', index: reasoningBlock.index, blockType: 'reasoning' } }
                  reasoningBlock.text += event.reasoning
                  yield { type: 'reasoning-delta', index: reasoningBlock.index, text: event.reasoning }
                }
              }
              if (event.text) {
                pendingText += event.text
                if (!fenceSeen) {
                  const fence = pendingText.indexOf('```')
                  let safeEnd = Math.max(0, pendingText.length - 2)
                  if (fence >= 0) {
                    const lineStart = Math.max(pendingText.lastIndexOf('\n', fence - 1), pendingText.lastIndexOf('\r', fence - 1)) + 1
                    const atLineStart = lineStart > 0 || textAtLineStart
                    safeEnd = atLineStart && /^ {0,3}$/.test(pendingText.slice(lineStart, fence)) ? lineStart : fence
                    fenceSeen = true
                  } else {
                    // Keep a possible indented opening fence intact across chunks.
                    const lineStart = Math.max(pendingText.lastIndexOf('\n'), pendingText.lastIndexOf('\r')) + 1
                    const atLineStart = lineStart > 0 || textAtLineStart
                    if (atLineStart && /^ {0,3}`{0,2}$/.test(pendingText.slice(lineStart))) safeEnd = Math.min(safeEnd, lineStart)
                  }
                  // The host may UTF-8 encode each delta separately. Keep both
                  // UTF-16 code units of a supplementary character together.
                  if (safeEnd > 0 && /[\uD800-\uDBFF]/.test(pendingText[safeEnd - 1])) safeEnd--
                  const ready = pendingText.slice(0, safeEnd)
                  pendingText = pendingText.slice(safeEnd)
                  yield* emitText(ready)
                }
              }
              for (const image of event.images ?? []) mergeImage(images, image)
              if (event.toolCalls) localCalls = event.toolCalls
              if (event.handoff && event.toolCalls?.length) ended = true
              if (event.done) ended = true
            }
            break
          } catch (error) {
            const retryable = !retriedFresh && startedWithContinuation && sessionId !== undefined && conversation !== undefined && !options.signal?.aborted
              && !toolCorrectionUsed
              && error instanceof WorkRequestError && error.code === 'INVALID_REQUEST'
              && error.upstreamCode === 710020202 && error.promptBytes <= DOUBAO_PROMPT_MAX_BYTES
              && !accepted && !textBlock && !reasoningBlock && !pendingText && !localCalls.length && !images.length && !ended
            if (!retryable) throw error
            // Finish cleanup of the rejected continuation before trying the full history once.
            const freshPrompt = fullPrompt()
            if (Buffer.byteLength(freshPrompt, 'utf8') > DOUBAO_PROMPT_MAX_BYTES) throw error
            this.conversations.forget(sessionId, current)
            retriedFresh = true
            conversation = undefined
            resolveProject = !project
            incremental = false
            prompt = freshPrompt
            pendingText = ''
            fenceSeen = false
            textAtLineStart = true
            ended = false
            localCalls = []
            images.length = 0
            nextIndex = 0
          }
        }
        if (!ended) throw new DoubaoError('工作响应未完成，未执行模型提出的工具调用。', 'STREAM_CLOSED', 502)
        const parsed = takePendingText()
        const checkedNative = validateDeclaredToolCalls(localCalls, tools)
        if (parsed.rejectedCalls || checkedNative.rejected) {
          const parsedReasons = parsed.rejectedReasons ?? []
          const parsedToolNames = parsed.rejectedToolNames ?? []
          const rejectionReasons = [...new Set([...parsedReasons, ...checkedNative.rejectedReasons])]
          const canCorrect = parsed.rejectedCalls && !checkedNative.rejected && !localCalls.length
            && !toolCorrectionUsed && !generatedInternally && !imageTurn && !compaction && !images.length
            && !parsedReasons.includes('unknown-tool')
            && !parsedToolNames.some(providerImageTool)
            && !parsed.calls.some(call => call.name === NATIVE_IMAGE_TOOL || providerImageTool(call.name))
          const repairTools = tools.filter(tool => tool.function?.name !== NATIVE_IMAGE_TOOL)
          const correction = canCorrect ? correctedToolPrompt(buildWorkPrompt(options, repairTools), repairTools, parsedReasons, parsedToolNames) : undefined
          if (correction) {
            // The rejected call never left this adapter. Replay only Host history
            // and the bounded schema guidance, clearing the cloud-side reply.
            toolCorrectionUsed = true
            tools = repairTools
            incremental = false
            prompt = correction
            pendingText = ''
            fenceSeen = false
            textAtLineStart = true
            ended = false
            localCalls = []
            images.length = 0
            continue
          }
          yield* emitText(parsed.text)
          throw invalidToolCallError(rejectionReasons, tools, toolCorrectionUsed)
        }
        yield* emitText(parsed.text)
        if (compaction && !textBlock?.text.trim()) throw new DoubaoError('上下文压缩未返回文本摘要。', 'EMPTY_RESPONSE', 502)
        if (imageTurn && !images.length) throw new DoubaoError('豆包未返回生成图片，未自动重试或转用第三方服务。', 'EMPTY_IMAGE_RESPONSE', 502)
        // Native local-command handoff wins to avoid executing the same action twice.
        calls = localCalls.length ? checkedNative.calls : parsed.calls
        const internalCalls = [...localCalls, ...parsed.calls].filter(call => call.name === NATIVE_IMAGE_TOOL)
        if (internalCalls.length) {
          if (!imageCapability || generatedInternally || internalCalls.length !== 1 || calls.length !== 1 || calls[0]?.name !== NATIVE_IMAGE_TOOL || parsed.rejectedCalls
            || [...localCalls, ...parsed.calls].some(call => call.name !== NATIVE_IMAGE_TOOL) || images.length) {
            throw new DoubaoError('豆包生图必须单独调用，一轮仅生成一张图片；未执行重复、混合或无效的生图调用。', 'INVALID_TOOL_CALL', 422)
          }
          const call = calls[0]!
          // Revalidate native-channel calls too, before issuing a billable request.
          let callArguments: unknown
          try { callArguments = JSON.parse(call.arguments) } catch { throw new DoubaoError('豆包生图参数无效，未发送生图请求。', 'INVALID_TOOL_CALL', 422) }
          const checked = parseToolCalls('```doubao-tool\n' + JSON.stringify({ name: call.name, arguments: callArguments }) + '\n```', [nativeImageTool()], () => call.id)
          const args = checked.calls[0] ? JSON.parse(checked.calls[0].arguments) as { prompt: string } : undefined
          if (checked.rejectedCalls || !args?.prompt.trim() || hasCurrentImage) throw new DoubaoError(hasCurrentImage
            ? '豆包原生生图暂不支持参考图或改图，未发送生图请求。'
            : '豆包生图描述无效，未发送生图请求。', hasCurrentImage ? 'UNSUPPORTED_IMAGE_INPUT' : 'INVALID_TOOL_CALL', 422)
          assertCurrent()
          // Host history does not contain this private tool pair. Its next turn
          // must replay full history instead of claiming an identical cloud prefix.
          if (sessionId) this.conversations.forget(sessionId, current)
          generatedInternally = true
          progress()
          const imageProject = await this.deps.resolveProject?.(current, options.signal) ?? this.deps.project?.() ?? project
          assertCurrent()
          const generated: DoubaoImage[] = []
          let imageEnded = false
          for await (const event of client.streamWorkChat('生成图片：' + args.prompt.trim(), {
            model: imageCapability, requestMode: 'chat', requestKind: 'harness', skill: 'imageGen', declaredTools: [],
            ...(imageProject ? { project: imageProject } : {}), signal: options.signal, onProgress: progress,
          })) {
            options.signal?.throwIfAborted()
            for (const image of event.images ?? []) mergeImage(generated, image)
            if (event.toolCalls?.length || event.handoff) throw new DoubaoError('豆包生图返回了不支持的工具调用，未交给 Harness 执行。', 'INVALID_TOOL_CALL', 422)
            if (event.done) imageEnded = true
          }
          if (!imageEnded) throw new DoubaoError('豆包生图响应未完成，未自动重试或转用第三方服务。', 'STREAM_CLOSED', 502)
          if (!generated.length) throw new DoubaoError('豆包未返回生成图片，未自动重试或转用第三方服务。', 'EMPTY_IMAGE_RESPONSE', 502)
          this.deps.onGenerated?.(current, args.prompt.trim(), generated)
          const result = generated.map(image => `![生成图片](${image.url})`).join('\n\n')
          if (textBlock?.text && !textBlock.text.endsWith('\n\n')) yield* emitText(textBlock.text.endsWith('\n') ? '\n' : '\n\n')
          yield* emitText(result + '\n\n')
          const toolResult = `[tool result ${call.id}] 豆包 Seedream 已生成图片：\n${result}\n这是本轮已完成的生图结果，不要再次生成或调用第三方生图。若用户还要求保存文件或制作其他产物，请继续使用本轮声明的 Harness 工具；否则简短确认完成。`
          prompt = conversation ? toolResult : fullPrompt() + '\n\n[assistant] ```doubao-tool\n' + JSON.stringify({ name: call.name, arguments: args }) + '\n```\n\n' + toolResult
          incremental = Boolean(conversation)
          pendingText = ''
          fenceSeen = false
          localCalls = []
          ended = false
          continue
        }
        break
      }
      if (!compaction && images.length) {
        if (imageTurn && latestUser) this.deps.onGenerated?.(current, flatten(latestUser.content), images)
        // Finish buffered prose before separating images into Markdown paragraphs.
        if (textBlock?.text && !textBlock.text.endsWith('\n\n')) yield* emitText(textBlock.text.endsWith('\n') ? '\n' : '\n\n')
        yield* emitText(images.map(image => `![生成图片](${image.url})`).join('\n\n'))
      }
      if (calls.some(call => providerImageTool(call.name))) throw new DoubaoError('本轮未开放第三方生图工具，调用未执行。', 'INVALID_TOOL_CALL', 422)
      const assistant: Block[] = [
        ...(textBlock ? [{ type: 'text', text: textBlock.text }] : []),
        ...calls.map(call => ({ type: 'tool-call', id: call.id, name: call.name, arguments: call.arguments })),
      ]
      yield* closeText()
      for (const call of calls) {
        options.signal?.throwIfAborted()
        const index = nextIndex++
        yield { type: 'block-start', index, blockType: 'tool-call' }
        // An aborted finish leaves an incomplete tool uncommitted; do not finalize it.
        options.signal?.throwIfAborted()
        yield { type: 'tool-call-delta', index, id: call.id, name: call.name, argumentsDelta: call.arguments }
        options.signal?.throwIfAborted()
        yield { type: 'block-end', index, block: { type: 'tool-call', id: call.id, name: call.name, arguments: call.arguments } }
      }
      options.signal?.throwIfAborted()
      if (sessionId && conversation && !generatedInternally && !toolCorrectionUsed) {
        const assistantHashes = projectMessages([{ role: 'assistant', content: assistant }]).map(message => message.hash)
        const messageHashes = [...context.messageHashes, ...assistantHashes]
        const { context: _oldContext, ...cursor } = conversation
        const completed = { ...cursor, ...(!options.purpose && assistantHashes.length && messageHashes.length <= MAX_CONTEXT_MESSAGE_HASHES ? { context: { ...context, messageHashes } } : {}) }
        try { this.conversations.set(sessionId, current, completed) }
        catch (error) {
          // Proven-prefix hashes are an optimization. Their size must not turn a
          // completed generation into failure or discard an accepted cloud cursor.
          if (!(error instanceof ConversationCapacityError) || !completed.context) throw error
          this.conversations.set(sessionId, current, cursor)
        }
      }
      yield { type: 'finish', reason: { kind: calls.length ? 'tool-calls' : 'stop' } }
    } catch (error) {
      onFailure(error)
      // Preserve received prose on failure; buffered tool calls are never dispatched.
      if (pendingText) yield* emitText(takePendingText().text)
      yield* closeText()
      yield this.failureChunk(error, options.signal)
    } finally { releaseCapacity?.(); releaseConversation?.(); releaseAccount?.() }
  }
}
export function createDoubaoAdapter(deps: AdapterDeps): DoubaoAdapter { return new DoubaoAdapter(deps) }
