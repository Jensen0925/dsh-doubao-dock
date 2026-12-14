/** Persist only the ownership and cursors needed to continue an upstream thread. */
import { chmodSync, existsSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { configDirectory } from './store.js'
import { AtomicReplaceCommittedError, atomicReplaceUtf8File, readBoundedUtf8File } from './file-io.js'
import type { Account } from './types.js'

export interface WorkConversation {
  conversationId: string
  /** Local protocol selection; never inferred from an upstream payload. */
  requestMode?: 'chat' | 'task'
  sectionId?: string
  messageIndex?: number
  localConversationId?: string
  context?: { systemHash: string; toolsHash: string; messageHashes: string[] }
}

export interface ConversationStore {
  get(sessionId: string, account: Account): WorkConversation | undefined
  /** Most recently confirmed upstream owner for this local Harness conversation. */
  getActiveAccountId?(sessionId: string): string | undefined
  set(sessionId: string, account: Account, value: WorkConversation): void
  /** Remove a rejected cloud cursor while retaining unrelated account bindings. */
  forget(sessionId: string, account: Account): void
  /** Reserve local cursor capacity before starting a billable cloud request. */
  reserve?(sessionId: string, account: Account): () => void
  /** Drop recomputable prefix hashes without discarding accepted cloud cursors. */
  clearContextCache?(accountId?: string): void
  /** Remove all cursors for this account while preserving history ownership. */
  forgetAccount?(accountId: string): void
}

interface Binding {
  sessionId: string
  accountId: string
  userId?: string
  conversation: WorkConversation
}

const MAX_BINDINGS = 4096
export const MAX_CONTEXT_MESSAGE_HASHES = 4096
const MAX_FILE_BYTES = 4_000_000
/** Prefix proofs are disposable and never own the durable cursor budget. */
export const MAX_CONTEXT_CACHE_BYTES = 1_000_000
const INVALID_BINDING = '豆包会话绑定参数无效。'
const READ_FAILURE = '豆包会话绑定无法读取。为避免重复创建云端会话，已停止加载；请备份并检查 conversation-bindings.json 后重试。'
const CAPACITY_FAILURE = '豆包会话绑定已达到本机保存上限，已有绑定已保留；请备份并整理 conversation-bindings.json 后重试。'
export class ConversationCapacityError extends Error {
  constructor() { super(CAPACITY_FAILURE) }
}

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(INVALID_BINDING)
  return value as Record<string, unknown>
}

function exactKeys(value: Record<string, unknown>, allowed: readonly string[]): void {
  if (Object.keys(value).some(key => !allowed.includes(key))) throw new Error(INVALID_BINDING)
}

function ownerId(value: unknown, maxLength: number): string {
  if (typeof value !== 'string' || !value || value.length > maxLength || /[\s\u0000-\u001f\u007f-\u009f]/u.test(value)) throw new Error(INVALID_BINDING)
  return value
}

function threadId(value: unknown, allowZero = true): string {
  if (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/u.test(value) || (!allowZero && value === '0')) throw new Error(INVALID_BINDING)
  return value
}

function conversation(value: unknown): WorkConversation {
  const row = object(value)
  exactKeys(row, ['conversationId', 'requestMode', 'sectionId', 'messageIndex', 'localConversationId', 'context'])
  const result: WorkConversation = { conversationId: threadId(row.conversationId, false) }
  if (row.requestMode !== undefined) {
    if (row.requestMode !== 'chat' && row.requestMode !== 'task') throw new Error(INVALID_BINDING)
    result.requestMode = row.requestMode
  }
  if (row.sectionId !== undefined) result.sectionId = threadId(row.sectionId)
  if (row.localConversationId !== undefined) result.localConversationId = threadId(row.localConversationId)
  if (row.messageIndex !== undefined) {
    if (typeof row.messageIndex !== 'number' || !Number.isSafeInteger(row.messageIndex) || row.messageIndex < 0) throw new Error(INVALID_BINDING)
    result.messageIndex = row.messageIndex
  }
  if (row.context !== undefined) {
    const context = object(row.context)
    exactKeys(context, ['systemHash', 'toolsHash', 'messageHashes'])
    const hash = (value: unknown): string => {
      if (typeof value !== 'string' || !/^[a-f0-9]{64}$/u.test(value)) throw new Error(INVALID_BINDING)
      return value
    }
    if (!Array.isArray(context.messageHashes) || context.messageHashes.length > MAX_CONTEXT_MESSAGE_HASHES) throw new Error(INVALID_BINDING)
    result.context = { systemHash: hash(context.systemHash), toolsHash: hash(context.toolsHash), messageHashes: Array.from(context.messageHashes, hash) }
  }
  return result
}

function owner(sessionId: unknown, account: Pick<Account, 'id' | 'identity'>): Omit<Binding, 'conversation'> {
  const result: Omit<Binding, 'conversation'> = { sessionId: ownerId(sessionId, 256), accountId: ownerId(account.id, 200) }
  if (account.identity?.userId !== undefined) result.userId = ownerId(account.identity.userId, 200)
  return result
}

function key(value: Omit<Binding, 'conversation'>): string {
  // Tuple encoding prevents separator collisions and isolates unverified owners.
  return JSON.stringify([value.sessionId, value.accountId, value.userId ?? null])
}

// Only sessions whose latest cursor was removed need a separate owner. Keep
// ordinary cursor files in the existing format and write both parts atomically.
type HistoryOwners = ReadonlyMap<string, string>
const serialize = (bindings: readonly unknown[], owners?: HistoryOwners): string => JSON.stringify(
  owners?.size ? { version: 2, bindings, historyOwners: Object.fromEntries(owners) } : { version: 1, bindings }, null, 2,
) + '\n'
const serializedBytes = (bindings: readonly unknown[]): number => Buffer.byteLength(serialize(bindings), 'utf8')
const historyOwnerBytes = (owners: HistoryOwners): number => owners.size
  ? Buffer.byteLength(serialize([], owners)) - serializedBytes([]) : 0
// The wrapper around a nonempty array has a fixed size; rows are separated by ",\n".
const ENVELOPE_BYTES = serializedBytes([null]) - Buffer.byteLength('    null')

function readHistoryOwners(raw: Record<string, unknown>): HistoryOwners {
  if (raw.version === 1) {
    exactKeys(raw, ['version', 'bindings'])
    return new Map()
  }
  if (raw.version !== 2) throw new Error(READ_FAILURE)
  exactKeys(raw, ['version', 'bindings', 'historyOwners'])
  const owners = new Map<string, string>()
  for (const [sessionId, accountId] of Object.entries(object(raw.historyOwners))) {
    owners.set(ownerId(sessionId, 256), ownerId(accountId, 200))
  }
  return owners
}

interface BindingChange { key: string; binding?: Binding; bytes: number; cacheBytes: number; active?: boolean }
const withoutContext = (binding: Binding): Binding => {
  const { context: _context, ...cursor } = binding.conversation
  return { ...binding, conversation: cursor }
}
function bindingChange(entryKey: string, binding?: Binding, active = false): BindingChange {
  if (!binding) return { key: entryKey, bytes: 0, cacheBytes: 0 }
  const bytes = serializedBytes([binding])
  return { key: entryKey, binding, bytes, cacheBytes: binding.conversation.context ? bytes - serializedBytes([withoutContext(binding)]) : 0, ...(active ? { active: true } : {}) }
}

/** Among live cursors for one session, the final row is the most recently used. */
function reorderActiveBindings(bindings: Map<string, Binding>, changes: readonly BindingChange[]): Map<string, Binding> {
  let ordered = [...bindings.values()]
  const sessions = new Map<string, string>()
  for (const change of changes) {
    if (!change.active || !change.binding) continue
    sessions.set(change.binding.sessionId, change.key)
  }
  for (const [sessionId, activeKey] of sessions) {
    const group = ordered.filter(binding => binding.sessionId === sessionId)
    const active = group.find(binding => key(binding) === activeKey)
    if (!active) continue
    const first = ordered.findIndex(binding => binding.sessionId === sessionId)
    const rest = ordered.filter(binding => binding.sessionId !== sessionId)
    group.splice(group.indexOf(active), 1)
    group.push(active)
    rest.splice(Math.min(first, rest.length), 0, ...group)
    ordered = rest
  }
  return new Map(ordered.map(binding => [key(binding), binding]))
}

export class MemoryConversationStore implements ConversationStore {
  protected bindings = new Map<string, Binding>()
  protected readonly bindingBytes = new Map<string, number>()
  protected readonly contextBytes = new Map<string, number>()
  protected readonly cacheRecency = new Map<string, true>()
  protected bytes = serializedBytes([])
  protected cacheBytes = 0
  protected historyOwners: HistoryOwners = new Map()
  private readonly reservations = new Map<string, { bytes: number; sessionId: string }>()

  get(sessionId: string, account: Account): WorkConversation | undefined {
    const entryKey = key(owner(sessionId, account)), found = this.bindings.get(entryKey)
    if (found?.conversation.context) { this.cacheRecency.delete(entryKey); this.cacheRecency.set(entryKey, true) }
    return found ? structuredClone(found.conversation) : undefined
  }

  getActiveAccountId(sessionId: string): string | undefined {
    return this.historyOwners.get(sessionId) ?? this.lastBinding(sessionId)?.accountId
  }

  private lastBinding(sessionId: string): Binding | undefined {
    return [...this.bindings.values()].reverse().find(binding => binding.sessionId === sessionId)
  }

  reserve(sessionId: string, account: Account): () => void {
    const identity = owner(sessionId, account), entryKey = key(identity)
    if (this.reservations.has(entryKey)) throw new Error('当前会话已有进行中的豆包请求，请等待该请求结束。')
    // Reserve the largest valid cursor, independently of optional prefix hashes.
    // Other accounts may finish their own requests while this one is in flight.
    const cursor: WorkConversation = { conversationId: 'x'.repeat(256), sectionId: 'x'.repeat(256), localConversationId: 'x'.repeat(256), messageIndex: Number.MAX_SAFE_INTEGER, requestMode: 'chat' }
    this.reservations.set(entryKey, { sessionId, bytes: serializedBytes([{ ...identity, conversation: cursor }]) })
    try { this.admit([]) } catch (error) { this.reservations.delete(entryKey); throw error }
    let released = false
    return () => { if (!released) { released = true; this.reservations.delete(entryKey) } }
  }

  private admit(initial: readonly BindingChange[], owners = this.historyOwners): void {
    const changes = new Map<string, BindingChange>()
    let bytes = this.bytes, cacheBytes = this.cacheBytes, count = this.bindings.size
    const stage = (change: BindingChange): void => {
      const prior = changes.get(change.key)
      const previousBytes = prior ? prior.bytes : this.bindingBytes.get(change.key) ?? 0
      const previousCache = prior ? prior.cacheBytes : this.contextBytes.get(change.key) ?? 0
      if (previousBytes && change.bytes) bytes += change.bytes - previousBytes
      else if (change.bytes) { bytes = count ? bytes + change.bytes - ENVELOPE_BYTES + 2 : change.bytes; count++ }
      else if (previousBytes) { bytes = count === 1 ? serializedBytes([]) : bytes - previousBytes + ENVELOPE_BYTES - 2; count-- }
      cacheBytes += change.cacheBytes - previousCache
      changes.set(change.key, { ...change, ...(prior?.active || change.active ? { active: true } : {}) })
    }
    // History-only entries use file bytes but never consume a cloud cursor slot.
    const ownerBytes = historyOwnerBytes(owners)
    const required = (): { bytes: number; count: number } => {
      let reservedBytes = bytes + ownerBytes, reservedCount = count
      const credited = new Set<string>()
      for (const [reservedKey, reservation] of this.reservations) {
        const change = changes.get(reservedKey)
        const current = change ? change.bytes : this.bindingBytes.get(reservedKey) ?? 0
        let growth = current ? Math.max(0, reservation.bytes - current)
          : reservedCount ? reservation.bytes - ENVELOPE_BYTES + 2 : reservation.bytes - serializedBytes([])
        if (!current) reservedCount++
        // A fresh cursor replaces its own source marker on the same write.
        // Count that space once, even with simultaneous account reservations.
        if (owners.has(reservation.sessionId) && !credited.has(reservation.sessionId)) {
          const remainingOwners = new Map(owners)
          remainingOwners.delete(reservation.sessionId)
          const replacedMetadata = ownerBytes - historyOwnerBytes(remainingOwners)
          growth = Math.max(0, growth - replacedMetadata)
          credited.add(reservation.sessionId)
        }
        reservedBytes += growth
      }
      return { bytes: reservedBytes, count: reservedCount }
    }
    for (const change of initial) stage(change)
    let usage = required()
    // Evicting hashes cannot create binding slots. Reject before changing any data.
    if (usage.count > MAX_BINDINGS) throw new ConversationCapacityError()
    if (cacheBytes > MAX_CONTEXT_CACHE_BYTES || usage.bytes > MAX_FILE_BYTES) {
      // The incoming cache is newest. Existing cache hits update this order only
      // in memory; reload starts from the deterministic persisted binding order.
      const incoming = new Set(initial.filter(change => change.cacheBytes > 0).map(change => change.key))
      const candidates = [...[...this.cacheRecency.keys()].filter(candidate => !incoming.has(candidate)), ...incoming]
      for (const candidate of candidates) {
        if (cacheBytes <= MAX_CONTEXT_CACHE_BYTES && usage.bytes <= MAX_FILE_BYTES) break
        const change = changes.get(candidate)
        const binding = change ? change.binding : this.bindings.get(candidate)
        if (!binding?.conversation.context) continue
        stage(bindingChange(candidate, withoutContext(binding)))
        usage = required()
      }
    }
    if (usage.bytes > MAX_FILE_BYTES) throw new ConversationCapacityError()
    if (changes.size) this.commit([...changes.values()], bytes, cacheBytes, owners)
  }

  set(sessionId: string, account: Account, value: WorkConversation): void {
    const identity = owner(sessionId, account)
    const entryKey = key(identity), binding = { ...identity, conversation: conversation(value) }
    const previous = this.bindings.get(entryKey)
    if (previous && previous.conversation.messageIndex === binding.conversation.messageIndex && isDeepStrictEqual(previous.conversation, binding.conversation)
      && this.cacheBytes <= MAX_CONTEXT_CACHE_BYTES && !this.historyOwners.has(sessionId) && this.lastBinding(sessionId) === previous) {
      if (previous.conversation.context) { this.cacheRecency.delete(entryKey); this.cacheRecency.set(entryKey, true) }
      return
    }
    const update = bindingChange(entryKey, binding, true)
    if (!this.historyOwners.has(sessionId)) return this.admit([update])
    const owners = new Map(this.historyOwners)
    owners.delete(sessionId)
    this.admit([update], owners)
  }

  forget(sessionId: string, account: Account): void {
    const entryKey = key(owner(sessionId, account))
    if (this.bindings.has(entryKey)) this.removeCursors([entryKey])
  }

  clearContextCache(accountId?: string): void {
    const changes = [...this.bindings].flatMap(([entryKey, binding]) => binding.conversation.context && (accountId === undefined || binding.accountId === accountId) ? [bindingChange(entryKey, withoutContext(binding))] : [])
    if (changes.length) this.admit(changes)
  }

  forgetAccount(accountId: string): void {
    const keys = [...this.bindings].flatMap(([entryKey, binding]) => binding.accountId === accountId ? [entryKey] : [])
    if (keys.length) this.removeCursors(keys)
  }

  private removeCursors(keys: string[]): void {
    // Resolve owners before deleting anything. An older cursor must never
    // become the source of Harness history just because a newer one was erased.
    const latest = new Map<string, string>()
    for (const [entryKey, binding] of this.bindings) latest.set(binding.sessionId, entryKey)
    const owners = new Map(this.historyOwners)
    for (const entryKey of keys) {
      const { sessionId, accountId } = this.bindings.get(entryKey)!
      if (!owners.has(sessionId) && latest.get(sessionId) === entryKey) owners.set(sessionId, accountId)
    }
    this.admit(keys.map(entryKey => bindingChange(entryKey)), owners)
  }

  protected commit(changes: readonly BindingChange[], bytes: number, cacheBytes: number, owners: HistoryOwners): void {
    for (const change of changes) {
      this.cacheRecency.delete(change.key)
      if (change.binding) {
        this.bindings.set(change.key, change.binding)
        this.bindingBytes.set(change.key, change.bytes)
        if (change.cacheBytes) { this.contextBytes.set(change.key, change.cacheBytes); this.cacheRecency.set(change.key, true) }
        else this.contextBytes.delete(change.key)
      } else { this.bindings.delete(change.key); this.bindingBytes.delete(change.key); this.contextBytes.delete(change.key) }
    }
    this.bindings = reorderActiveBindings(this.bindings, changes)
    this.historyOwners = owners
    this.bytes = bytes
    this.cacheBytes = cacheBytes
  }
}

export class FileConversationStore extends MemoryConversationStore {
  readonly file: string

  constructor(readonly directory = configDirectory()) {
    super()
    this.file = join(directory, 'conversation-bindings.json')
    if (!existsSync(this.file)) return
    try {
      const raw = object(JSON.parse(readBoundedUtf8File(this.file, MAX_FILE_BYTES)))
      this.historyOwners = readHistoryOwners(raw)
      if (!Array.isArray(raw.bindings) || raw.bindings.length > MAX_BINDINGS) throw new Error(READ_FAILURE)
      const restored = new Map<string, Binding>()
      for (const entry of raw.bindings) {
        const row = object(entry)
        exactKeys(row, ['sessionId', 'accountId', 'userId', 'conversation'])
        const identity = owner(row.sessionId, { id: row.accountId as string, identity: row.userId === undefined ? undefined : { userId: row.userId as string } })
        const binding = { ...identity, conversation: conversation(row.conversation) }
        const entryKey = key(binding)
        if (restored.has(entryKey)) throw new Error(READ_FAILURE)
        restored.set(entryKey, binding)
        const change = bindingChange(entryKey, binding)
        this.bindingBytes.set(entryKey, change.bytes)
        if (change.cacheBytes) { this.contextBytes.set(entryKey, change.cacheBytes); this.cacheRecency.set(entryKey, true); this.cacheBytes += change.cacheBytes }
      }
      this.bindings = restored
      this.bytes = serializedBytes([...restored.values()])
    } catch { throw new Error(READ_FAILURE) }
  }

  protected override commit(changes: readonly BindingChange[], bytes: number, cacheBytes: number, owners: HistoryOwners): void {
    const draft = new Map(this.bindings)
    for (const change of changes) {
      if (change.binding) draft.set(change.key, change.binding)
      else draft.delete(change.key)
    }
    const ordered = reorderActiveBindings(draft, changes)
    try { this.persist([...ordered.values()], owners) }
    catch (error) {
      // A directory flush can fail after rename. Keep memory aligned with the
      // visible replacement while reporting that durability remains uncertain.
      if (error instanceof AtomicReplaceCommittedError) super.commit(changes, bytes, cacheBytes, owners)
      throw error
    }
    super.commit(changes, bytes, cacheBytes, owners)
  }

  private persist(bindings: readonly Binding[], owners: HistoryOwners): void {
    const serialized = serialize(bindings, owners)
    mkdirSync(this.directory, { recursive: true, mode: 0o700 })
    chmodSync(this.directory, 0o700)
    atomicReplaceUtf8File(this.file, serialized)
  }
}
