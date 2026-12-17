/**
 * Doubao work protocol, adapted from dsh-connect-doubao.
 * Copyright (c) 2026 Wahwayhale. MIT, see THIRD_PARTY_NOTICES.md.
 * No credentials, private device IDs, or local desktop databases are embedded.
 */
import { randomUUID } from 'node:crypto'
import { hostname } from 'node:os'
import type { ModelConfig, QuotaSummary } from '../types.js'
import type { WorkConversation } from '../conversations.js'
import { DEFAULT_CONTEXT_WINDOW } from '../model-context.js'
import { requiresSubscription } from '../model-access.js'
import type { UploadedWorkImage } from './image-input.js'

export const DOUBAO_ORIGIN = 'https://www.doubao.com'
export const DEFAULT_BOT_ID = '7338286299411103781'
export const PATHS = {
  chat: '/chat/completion', identity: '/passport/account/info/v2/',
  models: '/alice/slot/action_bar_v3/brief_list',
  quota: '/alice/commerce/sale/subscription/quota/summary/',
  campaign: '/alice/ug/campaign/v3/detail/', checkin: '/alice/ug/campaign/landing/checkin',
  ack: '/alice/office/tool_local/msg/ack', upload: '/alice/office/tool_local/upload_command_result',
  projectList: '/im/project/list', projectCreate: '/im/project/create',
  complete: '/alice/office/tool_local/msg/complete', breakStream: '/im/message/break_stream_msg',
  // Sub-agent (complex task) continuations are fetched after the main reply ends.
  asyncStream: '/chat/async/chunk_stream',
} as const
// The PC campaign's task is discovered before any claim; this is not proof of eligibility.
export const DAILY_CHECKIN_GROUP = 'pc_incentive_task_mvp_v3'
const GROUPED_NUMBER = /^(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d+)?$/
const MAX_DATE_MS = 8.64e15

export function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}
export const string = (value: unknown): string | undefined => typeof value === 'string' && value.length > 0 ? value : undefined
export function number(value: unknown): number | undefined {
  if (typeof value === 'string' && GROUPED_NUMBER.test(value)) value = Number(value.replaceAll(',', ''))
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined
}

export interface DailyCheckinTask { scene: string; checkedInToday: boolean; reward?: number; rewardFailed: boolean }
export interface CheckinResult { status: 'success' | 'already' | 'unavailable'; reward?: number; message?: string }
export interface CheckinObservation { status: 'pending' | 'already' | 'unavailable'; reward?: number; message?: string }

/** A missing task is meaningful only in a well-formed reply for the requested campaign. */
export function parseDailyCheckin(payload: unknown): DailyCheckinTask | undefined {
  const data = record(record(payload)?.data)
  if (!data || !Array.isArray(data.tasks) || data.tasks.some(task => !record(task))) throw new Error('豆包签到活动响应缺少有效任务列表。')
  const group = string(data.campaign_group_code) ?? string(data.campaign_code)
  if (group !== DAILY_CHECKIN_GROUP) throw new Error('豆包签到活动响应未确认当前活动。')
  const task = data.tasks.map(record).find(row => row?.campaign_code === 'daily_signin' || row?.task_kind === 'daily_signin')
  if (!task) return undefined
  const scene = string(task.campaign_group_code) ?? group
  const daily = record(task.daily_checkin)
  if (scene !== group || !daily || typeof daily.checked_in_today !== 'boolean') throw new Error('豆包签到任务状态尚未确认。')
  const reward = number(record(daily.reward)?.reward_amount)
  return { scene, checkedInToday: daily.checked_in_today, ...(reward !== undefined ? { reward } : {}), rewardFailed: number(daily.reward_status) === 4 }
}

/** Only the upstream's explicit acknowledgement proves a successful claim. */
export function parseCheckinResult(payload: unknown): CheckinResult {
  const data = record(record(payload)?.data)
  if (!data || data.checked_in !== true) throw new Error('豆包未确认签到完成。')
  if (number(data.reward_status) === 4) throw new Error('豆包已记录签到，但签到奖励发放失败。')
  const reward = number(data.reward_amount)
  return { status: data.idempotent === true ? 'already' : 'success', ...(reward !== undefined ? { reward } : {}) }
}

/** Display fields must survive the same validation after a save and reload. */
function menuLabel(value: unknown, max: number): string | undefined {
  if (typeof value !== 'string' || /[\u0000-\u001f\u007f-\u009f]/.test(value)) return undefined
  const label = value.trim()
  return label && label.length <= max ? label : undefined
}

function modelBadge(tags: unknown): string | undefined {
  if (!Array.isArray(tags)) return undefined
  const seen = new Set<string>()
  let badge = ''
  for (const tag of tags) {
    const label = menuLabel(record(tag)?.text, 100)
    if (!label || seen.has(label)) continue
    const next = badge ? badge + ' · ' + label : label
    // Keep complete tags so a partial multiplier is never displayed.
    if (next.length > 100) continue
    seen.add(label)
    badge = next
  }
  return badge || undefined
}

/** IDs are deliberately strings. Only models explicitly grouped as work are offered. */
export function parseModels(payload: unknown): ModelConfig[] {
  const data = record(record(payload)?.data)
  const entries = Array.isArray(data?.entry_list) ? data.entry_list : []
  const rows: ModelConfig[] = []
  const seen = new Set<string>()
  for (const rawEntry of entries) {
    const entry = record(rawEntry)
    const active = record(entry?.active_switch_conf)
    const menu = record(active?.menu_conf_v2)
    const modelList = record(menu?.model_list)
    const legacy = record(active?.menu_conf)
    const items = Array.isArray(modelList?.item_list) ? modelList.item_list : legacy?.item_list
    if (!Array.isArray(items)) continue
    for (const raw of items) {
      const item = record(raw)
      const id = string(item?.model_item_key)
      const name = menuLabel(item?.name, 100)
      if (!item || !id || !name || !/^[A-Za-z0-9][\w-]{0,199}$/.test(id) || seen.has(id)) continue
      if (item.default_mode !== '3' && item.default_mode !== 3 && !name.startsWith('工作任务')) continue
      if (id === '4' || /即将下线|已下线/.test(name)) continue
      seen.add(id)
      const options = record(item.reasoning_effort_config)?.option_list
      const levels = Array.isArray(options) ? options.flatMap((rawOption) => {
        const option = record(rawOption)
        const level = number(option?.level)
        const label = menuLabel(option?.name, 40)
        return level === undefined || !label || !Number.isSafeInteger(level) ? [] : [{ id: String(level), name: label, level }]
      }) : []
      const badge = modelBadge(item.tag_list)
      rows.push({
        id, modelItemKey: id, name, enabled: false, mode: 'work', source: 'remote',
        // Only claim reasoning when the live menu provides its supported effort ladder.
        contextWindow: DEFAULT_CONTEXT_WINDOW, maxTokens: 8192, images: false, reasoning: levels.length > 0, tools: true, thinking: levels.length > 0 ? 'enabled' : 'disabled',
        ...(badge ? { badge } : {}),
        ...(requiresSubscription({ name }) ? { subscriptionRequired: true } : {}),
        ...(levels.length ? { reasoningLevels: uniqueReasoningLevels(levels) } : {}),
      })
    }
  }
  return rows
}

function uniqueReasoningLevels(levels: ModelConfig['reasoningLevels']): NonNullable<ModelConfig['reasoningLevels']> {
  const seen = new Set<number>()
  return (levels ?? []).filter(level => {
    if (seen.has(level.level)) return false
    seen.add(level.level)
    return true
  })
}

/** Discovery returns the full ladder. At the storage boundary preserve menu
 * order, the saved preference and the last valid level used by buildWorkBody. */
export function storableModel(row: ModelConfig, preferredEffort = row.defaultReasoningEffort): ModelConfig {
  if (!row.reasoningLevels?.length) return row
  const levels = row.reasoningLevels.filter(item => item.level >= 0 && item.level <= 100 && Number.isSafeInteger(item.level)
    && menuLabel(item.name, 40) && menuLabel(item.id, 20))
  if (levels.length === row.reasoningLevels.length && levels.length <= 20) return row
  const result = { ...row }
  if (levels.length > 20) {
    const selected = levels.findIndex(item => item.id === preferredEffort)
    const extra = selected >= 19 && selected < levels.length - 1 ? [levels[selected]] : []
    result.reasoningLevels = [...levels.slice(0, 19 - extra.length), ...extra, levels[levels.length - 1]]
  } else if (levels.length) result.reasoningLevels = levels
  else {
    delete result.reasoningLevels
    result.reasoning = false
    result.thinking = 'disabled'
  }
  if (!result.reasoningLevels?.some(level => level.id === result.defaultReasoningEffort)) delete result.defaultReasoningEffort
  return result
}

function pointAmount(value: unknown): number | undefined {
  const parsed = number(value)
  return parsed !== undefined && parsed <= Number.MAX_SAFE_INTEGER ? parsed : undefined
}

/** Quota amounts stay unknown when the server supplies neither amounts nor percentage. */
export function parseQuota(payload: unknown): QuotaSummary {
  const data = record(record(payload)?.data)
  if (!data) throw new Error('额度响应缺少数据。')
  const windows: QuotaSummary['windows'] = []
  const now = Date.now()
  let available: number | undefined
  let expiringSoon: number | undefined
  for (const sectionKey of ['window_limit_section', 'enterprise_window_limit_section', 'incentive_quota_section']) {
    const section = record(data[sectionKey])
    const groups = Array.isArray(section?.window_limit_groups) ? section.window_limit_groups : []
    for (const rawGroup of groups) {
      const group = record(rawGroup)
      for (const rawWindow of Array.isArray(group?.window_limits) ? group.window_limits : []) {
        const limit = record(rawWindow)
        if (!limit) continue
        const type = number(limit.window_type)
        const name = menuLabel(group?.feature_group_name, 200) ?? ({ 1: '5 小时额度', 2: '每周额度', 3: '活动赠送额度', 4: '套餐积分' } as Record<number, string>)[type ?? 0] ?? '可用额度'
        const total = pointAmount(limit.total_amount)
        const used = pointAmount(limit.used_amount)
        const percent = number(limit.used_percent)
        const end = number(limit.end_time)
        const actualAmounts = total !== undefined && used !== undefined
        // Rolling usage windows constrain the same credits; adding them double-counts.
        if (actualAmounts && (type === 3 || type === 4)) available = (available ?? 0) + Math.max(0, total - used)
        // Only explicit incentive windows with a real point balance can contribute.
        // Percentage windows and subscription credits are not reported as expiring points.
        if (sectionKey === 'incentive_quota_section' && type === 3 && actualAmounts && end !== undefined) {
          const endMs = end < 1e12 ? end * 1000 : end
          const remaining = Math.max(0, total - used)
          if (endMs > now && endMs <= now + 7 * 24 * 60 * 60 * 1000) expiringSoon = (expiringSoon ?? 0) + remaining
        }
        windows.push({
          name,
          ...(actualAmounts ? { total, used, remaining: Math.max(0, total - used), unit: '积分' }
            : percent !== undefined ? { total: 100, used: Math.min(percent, 100), remaining: Math.max(0, 100 - percent), unit: '%' } : {}),
          ...(end && end > 0 && (end < 1e12 ? end * 1000 : end) <= MAX_DATE_MS ? { resetAt: new Date(end < 1e12 ? end * 1000 : end).toISOString() } : {}),
        })
      }
    }
  }
  const subscription = record(record(data.current_subscription)?.display)
  const planName = menuLabel(subscription?.short_name, 200) ?? menuLabel(subscription?.product_name, 200)
  return {
    ...(planName ? { planName } : {}),
    ...(pointAmount(available) !== undefined ? { available } : {}),
    ...(pointAmount(expiringSoon) !== undefined ? { expiringSoon } : {}),
    windows, updatedAt: new Date().toISOString(),
  }
}

export type WorkRequestMode = 'chat' | 'task'
export interface WorkBodyOptions {
  model: ModelConfig
  images?: readonly UploadedWorkImage[]
  requestMode?: WorkRequestMode
  reasoningEffort?: string
  conversation?: WorkConversation
  clearContext?: boolean
  runtimeRoot: string
  deviceId: string
  aid: string
  clientEnvId: string
  /** Bind only a newly created conversation; never move an existing thread. */
  project?: { projectId: string; projectName?: string }
  skill?: 'imageGen'
}

/** Mirror the actual work-mode request shape, with this plugin's own private runtime. */
export function buildWorkBody(prompt: string, options: WorkBodyOptions): Record<string, unknown> {
  const model = options.model
  const conversation = options.conversation
  const levels = model.reasoningLevels?.length ? model.reasoningLevels : [{ id: '3', name: '低', level: 3 }, { id: '4', name: '中', level: 4 }, { id: '5', name: '高', level: 5 }]
  const named = { low: 3, medium: 4, mid: 4, high: 5, xhigh: 6, max: 7 } as Record<string, number>
  const requestedEffort = options.reasoningEffort ?? model.defaultReasoningEffort
  const selected = levels.find(level => level.id === requestedEffort)
    ?? (requestedEffort ? levels.find(level => level.level === named[requestedEffort]) : undefined)
    ?? levels.at(-1)
  const effort = selected?.level ?? 5
  const localMessageId = randomUUID()
  const project = !conversation && options.project && /^\d{1,32}$/.test(options.project.projectId) ? options.project : undefined
  const taskParam = options.requestMode === 'chat' ? undefined : {
    thread_local_message_id: [localMessageId],
    client_option: {
      shared_folder_path: [options.runtimeRoot], enable_sandbox: true,
      os: process.platform === 'win32' ? 'Windows' : process.platform, client_env_id: options.clientEnvId,
      sandbox_id: `route-${randomUUID()}`, workspace: options.runtimeRoot,
      agent_workspace: { agent_workspace: options.runtimeRoot, local_skill_paths: [] },
      // Remote planning is allowed; all real user-workspace operations still require Harness tools.
      sandbox_auth_type: 2,
    },
    runtime_type: 2, need_modify_conversation: false,
    agent_task_param: { runtime_type: 2, device_name: hostname(), workspace: options.runtimeRoot, local_device_id: options.deviceId, local_app_id: options.aid, sandbox_auth_type: 2 },
    agent_task_param_change: { runtime_changed: false, device_changed: false, sandbox_auth_type_changed: false },
    task_input_json: JSON.stringify({
      text: prompt, files: [], skills: [],
      ...(project ? { agents_md: { files: [], state: 2 }, project_context: {
        project_id: project.projectId, project_name: project.projectName ?? '', projectUserRole: 'owner', folders: [],
      } } : {}),
    }),
    ...(project ? { project_id: project.projectId, project_version: '0' } : {}),
  }
  const modelItemKey = model.modelItemKey
  return {
    messages: [{ local_message_id: localMessageId, message_status: 0, content_block: [...(options.images?.length ? [{
      block_type: 10052, block_id: randomUUID(), parent_id: '', meta_info: [], append_fields: [],
      content: { pc_event_block: '', attachment_block: { attachments: options.images.map(image => ({
        type: 1, identifier: randomUUID(), image: { name: image.name, uri: image.key,
          image_ori: { url: '', width: image.width ?? 0, height: image.height ?? 0, format: image.name.split('.').at(-1) ?? '', url_formats: {} } },
        parse_state: 0, review_state: 1, upload_status: 1, progress: 100, src: '',
      })) } },
    }] : []), {
      block_type: 10000, block_id: randomUUID(), parent_id: '', meta_info: [], append_fields: [],
      content: { text_block: { text: prompt, icon_url: '', icon_url_dark: '', summary: '' }, pc_event_block: '' },
    }] }],
    option: {
      send_message_scene: '', create_time_ms: Date.now(), collect_id: '', is_audio: false,
      answer_with_suggest: false, agent_mode: 1, tts_switch: false, need_deep_think: model.reasoning && model.thinking !== 'disabled' ? 10001 : 0,
      click_clear_context: options.clearContext === true, from_suggest: false, is_regen: false, is_replace: false,
      is_from_click_option: false, is_from_click_softlink: false, disable_sse_cache: false,
      select_text_action: '', is_select_text: false, resend_for_regen: false, scene_type: 0,
      unique_key: randomUUID(), start_seq: 0, need_create_conversation: !conversation,
      ...(!conversation ? {
        conversation_init_option: { need_ack_conversation: true, ...(project ? { project_id: project.projectId } : {}) }, conversation_mode: 2,
        conversation_init_ext: { model_item_key: modelItemKey, reasoning_effort: String(effort), mode_id: '3' },
      } : {}),
      regen_query_id: [], edit_query_id: [], regen_instruction: '', no_replace_for_regen: false,
      message_from: 0, shared_app_name: '', shared_app_id: '',
      sse_recv_event_options: { support_chunk_delta: true }, support_lazy_fetch_stream: taskParam !== undefined,
      is_ai_playground: false, is_old_user: true,
      ...(taskParam ? { general_task_param: taskParam } : { conversation_mode: 2 }),
      recovery_option: { is_recovery: false, req_create_time_sec: Math.floor(Date.now() / 1000), append_sse_event_scene: 0 },
      message_storage_type: 0, related_deleted_message_ids: {}, connector_info_list: [],
      model_config: {
        model_item_key: modelItemKey, reasoning_effort: effort,
        model_extra_params: { input_token_limit: '256k', ...(modelItemKey === 'seed-lite-7b' ? { reasoning_effort: ({ 3: 'low', 4: 'mid', 5: 'high' } as Record<number, string>)[effort] ?? String(effort) } : {}) },
      },
      aggregate_params: {
        mention_skill_list: '[]', mention_plugin_list: '[]', mention_ext: '[{}]', conversation_mode: conversation && taskParam ? '' : '2',
        mode_id: '3', model_item_key: modelItemKey, agent_mode: '1', reasoning_effort: String(effort), provider_id: '',
      },
    },
    client_meta: {
      ...(!conversation ? { local_conversation_id: `local_${randomUUID()}` } : {}),
      conversation_id: conversation?.conversationId ?? '', bot_id: DEFAULT_BOT_ID,
      last_section_id: conversation?.sectionId ?? '', last_message_index: conversation?.messageIndex ?? null,
      local_permissions: [],
    },
    user_context: [],
    ext: {
      agent_mode: '1', use_deep_think: String(model.reasoning && model.thinking !== 'disabled' ? 10001 : 0), sub_conv_firstmet_type: '1',
      ...(taskParam ? { general_task_param: JSON.stringify(taskParam) } : {}), collection_id: '', is_finish: '1',
      ...(!conversation ? { conversation_init_option: JSON.stringify({ need_ack_conversation: true, ...(project ? { project_id: project.projectId } : {}) }) } : {}),
      ...(options.skill === 'imageGen' ? { input_skill: JSON.stringify({ skill_id: '3', skill_type: 3, variables: {} }) } : {}),
      commerce_credit_config_enable: '0',
    },
  }
}

export interface DoubaoFrame { id?: string; event?: string; data: string }
function parseFrame(block: string): DoubaoFrame | undefined {
  const frame: DoubaoFrame = { data: '' }
  const data: string[] = []
  for (const line of block.split(/\r?\n/)) {
    if (!line || line.startsWith(':')) continue
    const colon = line.indexOf(':')
    const field = colon < 0 ? line : line.slice(0, colon)
    const value = colon < 0 ? '' : line.slice(colon + 1).replace(/^ /, '')
    if (field === 'event') frame.event = value
    else if (field === 'id') frame.id = value
    else if (field === 'data') data.push(value)
  }
  frame.data = data.join('\n')
  return frame.event || frame.data ? frame : undefined
}

export class FrameSizeError extends Error {}

/** Scan only new input and its three-character boundary; join each completed frame once. */
export class DoubaoFrameParser {
  private parts: string[] = []
  private size = 0
  private tail = ''
  constructor(private readonly maxCharacters = Infinity) {}
  get rest(): string { return this.parts.join('') }

  push(chunk: string, final = false): DoubaoFrame[] {
    const frames: DoubaoFrame[] = []
    const prefix = this.tail
    const scan = prefix + chunk
    const separators = /\r?\n\r?\n/g
    let start = 0
    let separator: RegExpExecArray | null
    while ((separator = separators.exec(scan))) {
      const end = separator.index - prefix.length
      this.assertSize(this.size + end - start)
      const prior = this.parts.join('')
      const block = end < 0 ? prior.slice(0, end) : prior + chunk.slice(start, end)
      const frame = parseFrame(block)
      if (frame) frames.push(frame)
      this.parts = []; this.size = 0
      start = end + separator[0].length
    }
    const remaining = chunk.slice(start)
    const tail = (start ? remaining : prefix + remaining).slice(-3)
    // A split delimiter may contribute up to three characters to the pending
    // buffer; do not charge those against the completed frame's content limit.
    const possibleSeparator = /(?:\r?\n\r?|\r)$/.exec(tail)?.[0].length ?? 0
    this.assertSize(this.size + remaining.length - possibleSeparator)
    if (remaining) { this.parts.push(remaining); this.size += remaining.length }
    this.tail = tail
    if (final) {
      // Match the transport's historical EOF flush, including a final CR/LF
      // that becomes part of the delimiter rather than the data field.
      if (this.size) frames.push(...this.push('\n\n'))
      this.parts = []; this.size = 0; this.tail = ''
    }
    return frames
  }

  private assertSize(size: number): void {
    if (size > this.maxCharacters) throw new FrameSizeError('SSE frame exceeds the character limit.')
  }
}

export function parseFrames(buffer: string): { frames: DoubaoFrame[]; rest: string } {
  const parser = new DoubaoFrameParser()
  return { frames: parser.push(buffer), rest: parser.rest }
}

const IMAGE_VARIANTS = ['image_ori_raw', 'image_ori', 'image_preview', 'image_thumb'] as const
export interface DoubaoImage {
  url: string
  key?: string
  taskId?: string
  width?: number
  height?: number
  /** Retained so later frames can upgrade a preview without downgrading an original. */
  variant?: typeof IMAGE_VARIANTS[number]
}

function creationImage(value: unknown): DoubaoImage | undefined {
  const creation = record(value), image = record(creation?.image)
  if (!image) return undefined
  for (const variant of IMAGE_VARIANTS) {
    const candidate = record(image[variant]), url = string(candidate?.url)?.trim()
    if (!url) continue
    // A rounded numeric task ID can alias several distinct images.
    const id = creation?.id
    const taskId = typeof id === 'number' && Number.isSafeInteger(id) && id >= 0 ? String(id) : string(id)?.trim()
    const key = string(image.key)?.trim()
    const width = candidate?.width, height = candidate?.height
    return { url, variant,
      ...(taskId ? { taskId } : {}), ...(key ? { key } : {}),
      ...(typeof width === 'number' && Number.isSafeInteger(width) && width > 0 ? { width } : {}),
      ...(typeof height === 'number' && Number.isSafeInteger(height) && height > 0 ? { height } : {}),
    }
  }
  return undefined
}

/** Merge by every stable alias, including identities learned in later frames. */
export function mergeImage(out: DoubaoImage[], image: DoubaoImage): void {
  const matches = out.flatMap((previous, index) => (image.taskId !== undefined && previous.taskId === image.taskId)
    || (image.key !== undefined && previous.key === image.key) || previous.url === image.url ? [index] : [])
  if (!matches.length) { out.push(image); return }
  const rank = (value: DoubaoImage): number => value.variant === undefined ? IMAGE_VARIANTS.length : IMAGE_VARIANTS.indexOf(value.variant)
  let merged = out[matches[0]]
  // A later frame may connect two earlier records that only knew different aliases.
  for (const next of [...matches.slice(1).map(index => out[index]), image]) {
    const [best, other] = rank(next) <= rank(merged) ? [next, merged] : [merged, next]
    // A thumbnail's dimensions do not describe the full-size result.
    merged = best.url === other.url ? { ...other, ...best } : { ...best }
    if (!merged.taskId && other.taskId) merged.taskId = other.taskId
    if (!merged.key && other.key) merged.key = other.key
  }
  out[matches[0]] = merged
  for (const index of matches.slice(1).reverse()) out.splice(index, 1)
}

/** Track creation results across streaming frames, preferring usable original images. */
export function collectImages(node: unknown, out: DoubaoImage[] = [], depth = 0): DoubaoImage[] {
  if (depth > 40 || node === null || typeof node !== 'object') return out
  if (Array.isArray(node)) { for (const value of node) collectImages(value, out, depth + 1); return out }
  const item = record(node)!
  if (item.block_type === 2074) {
    const creations = record(record(item.content)?.creation_block)?.creations
    if (Array.isArray(creations)) for (const raw of creations) {
      const image = creationImage(raw)
      if (!image) continue
      mergeImage(out, image)
    }
  }
  if (item.block_type === 10084) {
    const media = record(record(item.content)?.rich_media_layout_block)?.media
    if (Array.isArray(media)) for (const raw of media) {
      const entry = record(raw)
      // Final answer creations also arrive in rich media layouts. The hidden
      // gen_image_block tool summary is not a delivered image result.
      if (entry?.type !== 6) continue
      const image = creationImage(entry.creation)
      if (image) mergeImage(out, image)
    }
  }
  for (const child of Object.values(item)) if (child !== null && typeof child === 'object') collectImages(child, out, depth + 1)
  return out
}

interface ThinkingRoot { id: string; closed: boolean }
export interface BlockState {
  // All descendants share the root's eligibility for anonymous deltas.
  thinkingRoots: Map<string, ThinkingRoot>
  active?: 'text' | 'reasoning'
  activeThinking?: ThinkingRoot
  titles: Set<string>
  titlesByBlock: Map<string, string>
  suppressedSummary: Map<string, string>
  summaryEmitted: Set<string>
  textByBlock: Map<string, string>
}
export function blockState(): BlockState { return { thinkingRoots: new Map(), titles: new Set(), titlesByBlock: new Map(), suppressedSummary: new Map(), summaryEmitted: new Set(), textByBlock: new Map() } }
function startAnswer(state: BlockState, id: string | undefined): void {
  // Only an identified answer supersedes the old root permanently. Anonymous
  // snapshots can still alternate between a parent's children and plain text.
  if (id && state.activeThinking) state.activeThinking.closed = true
  state.active = 'text'
  state.activeThinking = undefined
}
export type TextPayloadKind = 'delta' | 'snapshot'
function blockText(value: string, state: BlockState, kind: TextPayloadKind, id: string | undefined, channel: 'text' | 'reasoning', field: 'text' | 'summary'): string {
  if (!id) return value
  const key = JSON.stringify([id, channel, field])
  const prior = state.textByBlock.get(key) ?? ''
  state.textByBlock.set(key, kind === 'delta' ? prior + value : value)
  // Only an explicitly identified cumulative snapshot may suppress prior output.
  // Revisions cannot retract streamed text; emit them whole and reset the baseline.
  return kind === 'snapshot' && value.startsWith(prior) ? value.slice(prior.length) : value
}
const PLACEHOLDER = /^(?:正在思考(?:中)?|思考中|已(?:完成)?(?:深度)?思考(?:\s*[（(].*[)）])?|深度思考(?:中)?|思考完成|正在(?:生成图片|生图)|已完成(?:图片生成|生图)|thinking|thought)(?:[.。…]+)?$/i
/** Harvest text blocks / deltas. Snapshot semantics require independent caller evidence,
 * including that each identified block covers its earlier deltas; never infer from text. */
export function collectText(node: unknown, state: BlockState, kind: TextPayloadKind = 'delta', depth = 0): { text: string; reasoning: string } {
  if (depth > 40) return { text: '', reasoning: '' }
  if (Array.isArray(node)) return node.map(value => collectText(value, state, kind, depth + 1)).reduce((out, value) => ({ text: out.text + value.text, reasoning: out.reasoning + value.reasoning }), { text: '', reasoning: '' })
  const item = record(node)
  if (!item) return { text: '', reasoning: '' }
  let text = ''
  let reasoning = ''
  if (typeof item.block_type === 'number') {
    const id = string(item.block_id)
    const parent = string(item.parent_id)
    const isRoot = item.block_type === 10040
    let root = parent ? state.thinkingRoots.get(parent) : undefined
    if (isRoot && id) {
      root = state.thinkingRoots.get(id)
      if (root?.id !== id) root = { id, closed: false }
      if (item.is_finish === true) root.closed = true
    }
    const thinking = isRoot || root !== undefined
    if (root && id) state.thinkingRoots.set(id, root)
    const content = record(item.content)
    const textBlock = record(content?.text_block)
    const thinkingBlock = record(content?.thinking_block)
    const value = typeof textBlock?.text === 'string' ? textBlock.text : undefined
    const summary = typeof textBlock?.summary === 'string' ? textBlock.summary : undefined
    // Explicit empty snapshot fields reset their own baselines, including a
    // text/summary pair where only the other field would normally be displayed.
    if (kind === 'snapshot' && value === '') blockText('', state, kind, id, thinking ? 'reasoning' : 'text', 'text')
    if (kind === 'snapshot' && thinking && summary === '') blockText('', state, kind, id, 'reasoning', 'summary')
    if (value) {
      const output = blockText(value, state, kind, id, thinking ? 'reasoning' : 'text', 'text')
      if (thinking) reasoning += output; else text += output
    }
    else if (thinking && summary && !PLACEHOLDER.test(summary.trim())) {
      const output = blockText(summary, state, kind, id, 'reasoning', 'summary')
      const title = id ? state.titlesByBlock.get(id) ?? (parent ? state.titlesByBlock.get(parent) : undefined)
        ?? (root ? state.titlesByBlock.get(root.id) : undefined) : undefined
      const normalized = summary.trim()
      const suppressed = id ? state.suppressedSummary.get(id) : undefined
      const emitted = id ? state.summaryEmitted.has(id) : false
      // A real SSE sequence emits a display title and then repeats that exact
      // text as the first summary, sometimes again on the finish frame. Suppress
      // only that same-block title echo; a finish echo may occur after a
      // different first summary. Do not infer cumulative snapshots from text
      // prefixes and keep ordinary repeated deltas.
      if (id && title === normalized && (!emitted || item.is_finish === true)) {
        state.suppressedSummary.set(id, normalized)
      } else if (id && !emitted && suppressed === normalized) {
        // Repeated echo of the suppressed first summary (e.g. finish frame).
      } else {
        reasoning += output
        if (id) state.summaryEmitted.add(id)
      }
      // Preserve the existing title presentation deduplication.
      state.titles.add(normalized)
    }
    if (thinking && thinkingBlock && thinkingBlock.empty_disable_click !== true) {
      const title = [thinkingBlock.finish_title, thinkingBlock.unfold_streaming_title, thinkingBlock.streaming_title]
        .find(candidate => typeof candidate === 'string' && candidate.trim() && !PLACEHOLDER.test(candidate.trim()))
      if (typeof title === 'string') {
        const normalized = title.trim()
        if (id) state.titlesByBlock.set(id, normalized)
        if (!state.titles.has(normalized)) { state.titles.add(normalized); reasoning += `${reasoning ? '\n\n' : ''}${title}\n\n` }
      }
    }
    if (!thinking && textBlock) {
      if (id) state.thinkingRoots.delete(id)
      startAnswer(state, id)
    } else if (isRoot && item.is_finish === true && state.active === 'reasoning' && root === state.activeThinking) {
      // A final answer may start directly with an anonymous delta. Late
      // patches with an explicit reasoning ID still belong to that block.
      state.active = undefined
      state.activeThinking = undefined
    } else if (thinking && !root?.closed && item.is_finish !== true && (value || !isRoot || state.active !== 'text' || item.is_finish === false)) {
      // Keep the old ID for late patches, but only the new root can direct
      // subsequent anonymous deltas even if the old finish marker is missing.
      if (state.activeThinking && root !== state.activeThinking) state.activeThinking.closed = true
      state.active = 'reasoning'
      state.activeThinking = root
    }
    // The text block above was already consumed; visit only nested block collections.
    for (const [key, child] of Object.entries(item)) {
      if (key === 'content') {
        for (const [contentKey, contentChild] of Object.entries(content ?? {})) if (contentKey !== 'text_block' && contentKey !== 'thinking_block') {
          const part = collectText(contentChild, state, kind, depth + 1); text += part.text; reasoning += part.reasoning
        }
      } else if (typeof child === 'object' && child !== null) { const part = collectText(child, state, kind, depth + 1); text += part.text; reasoning += part.reasoning }
    }
  } else if (typeof item.text === 'string' && !('content_block' in item) && !('message' in item) && (typeof item.id === 'string' || depth === 0)) {
    const id = string(item.id)
    const thinking = id ? state.thinkingRoots.has(id) : state.active === 'reasoning'
    if (id && !thinking) startAnswer(state, id)
    const output = blockText(item.text, state, kind, id, thinking ? 'reasoning' : 'text', 'text')
    if (thinking) reasoning = output; else text = output
  } else {
    for (const child of Object.values(item)) if (typeof child === 'object' && child !== null) { const part = collectText(child, state, kind, depth + 1); text += part.text; reasoning += part.reasoning }
  }
  return { text, reasoning }
}
