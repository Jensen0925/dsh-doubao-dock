import type { WorkTimeouts } from './doubao/work-timeouts.js'

/** Authentication belongs to the user's Doubao Work account, never Ark API keys. */
export interface DoubaoSessionSecret {
  cookie: string
  userAgent: string
  referer?: string
  secChUa?: string
  query?: Record<string, string>
  capturedAt: string
}
export interface SessionIdentity { userId?: string; nickname?: string; avatarUrl?: string }
export interface AccountBackupEntry { label: string; session: DoubaoSessionSecret }
export interface AccountBackup {
  format: 'dsh-doubao-dock.accounts'
  version: 1
  exportedAt: string
  accounts: AccountBackupEntry[]
}
/** Identity must come from a fresh upstream verification, never from the backup. */
export interface VerifiedAccountImport extends AccountBackupEntry { identity: SessionIdentity & { userId: string } }
export interface Account {
  id: string
  label: string
  session: DoubaoSessionSecret
  identity?: SessionIdentity
  source: 'browser' | 'manual' | 'local'
  createdAt: string
}
export interface ModelConfig {
  id: string
  name: string
  displayName?: string
  pinned?: boolean
  order?: number
  modelItemKey: string
  mode: 'work'
  source: 'remote' | 'fallback' | 'manual'
  badge?: string
  /** Product requirement, not a claim that the active account has a subscription. */
  subscriptionRequired?: boolean
  reasoningLevels?: Array<{id: string; name: string; level: number}>
  defaultReasoningEffort?: string
  enabled: boolean
  contextWindow: number
  maxTokens: number
  /** Native image input, configured per model when the upstream menu omits modality metadata. */
  images: boolean
  reasoning: boolean
  tools: boolean
  thinking: 'auto' | 'enabled' | 'disabled'
}
export interface QuotaWindow { name: string; remaining?: number; used?: number; total?: number; unit?: string; resetAt?: string }
export interface QuotaSummary { planName?: string; available?: number; expiringSoon?: number; windows: QuotaWindow[]; updatedAt: string }
export interface Health {
  state: 'available' | 'credentials' | 'rate_limited' | 'network' | 'error' | 'unknown'
  checkedAt: string
  latencyMs?: number
  message?: string
}
export type ActivityCategory = 'checkin' | 'account' | 'model' | 'quota' | 'connection'
export type ActivityOutcome = 'success' | 'error' | 'partial' | 'info'
export interface ActivityItem {
  id?: string
  accountId?: string
  accountLabel?: string
  outcome: 'success' | 'already' | 'unavailable' | 'error'
  detail?: string
  /** Only newly confirmed claims contribute to activity rewards. */
  reward?: number
  errorCode?: string
  suggestion?: string
}
export interface Activity {
  id: string
  time: string
  action: string
  status: 'success' | 'error'
  category?: ActivityCategory
  title?: string
  detail?: string
  outcome?: ActivityOutcome
  source?: 'manual' | 'auto'
  accountId?: string
  /** A label snapshot remains readable after an account is renamed or removed. */
  accountLabel?: string
  modelName?: string
  durationMs?: number
  reward?: number
  repeatCount?: number
  errorCode?: string
  suggestion?: string
  fromId?: string
  toId?: string
  fromLabel?: string
  toLabel?: string
  switchReason?: string
  requestResult?: string
  items?: ActivityItem[]
  followup?: 'model'
}
export type ActivityMetadata = Omit<Activity, 'id' | 'time' | 'action' | 'status'>
export interface CheckinStatus {
  /** Calendar day in Asia/Shanghai, independently of the host's timezone. */
  date: string
  checkedAt: string
  status: 'success' | 'already' | 'unavailable' | 'error'
  message?: string
  reward?: number
  /** Persisted retry metadata; never includes upstream response bodies. */
  attempts?: number
  code?: string
}
/** Read-only daily observation, independent of claim attempts and retry barriers. */
export interface CheckinCheck {
  date: string
  checkedAt: string
  status: 'pending' | 'already' | 'unavailable' | 'error'
  message?: string
  code?: string
}
export interface DockState {
  version: 2
  accounts: Account[]
  activeAccountId: string | null
  /** Opt-in account failover; never enables generic host retries or check-in. */
  autoSwitch: boolean
  /** Only explicitly selected accounts participate; new accounts stay out. */
  accountPoolIds: string[]
  models: ModelConfig[]
  /** Optional account-specific model settings, keyed only by stable local account ID. */
  modelProfiles?: Record<string, ModelConfig[]>
  /** Compare-and-set version of catalog and user model preferences. */
  modelRevision: number
  workTimeouts: WorkTimeouts
  /** Stable, hashed owner keys survive removing/re-adding a local account. */
  requestBarriers: Record<string, RequestBarrier>
  /** Persisted before network dispatch; unfinished entries require reconciliation. */
  requestIntents: Record<string, GenerationIntent>
  activities: Activity[]
  health: Record<string, Health>
  quota: Record<string, QuotaSummary>
  autoCheckin: boolean
  creditWarning: number | null
  checkins: Record<string, CheckinStatus>
  checkinChecks: Record<string, CheckinCheck>
}
export interface PublicAccount extends Omit<Account, 'session'> { sessionHint: string; health?: Health; quota?: QuotaSummary; checkin?: CheckinStatus; checkinCheck?: CheckinCheck }
export interface RequestBarrier {
  code: 'RISK_CHALLENGE' | 'REQUEST_RESTRICTED' | 'GENERATION_UNCONFIRMED'
  recordedAt: string
}
export interface AccountRequestStatus {
  state: 'paused' | 'cooldown'
  code: RequestBarrier['code'] | 'REQUEST_PAUSED' | 'REQUEST_COOLDOWN'
  message: string
  retryAt?: string
}
export interface GenerationIntent {
  operationId: string
  createdAt: string
}
