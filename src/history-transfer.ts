/** Short-lived, one-conversation approval before sending Host history to another account. */
import { createHash, randomUUID } from 'node:crypto'
import type { Account } from './types.js'

const APPROVAL_TTL_MS = 5 * 60_000
const MAX_REQUESTS = 128

interface TransferRequest {
  id: string
  sessionId: string
  fromAccountId: string
  toAccountId: string
  targetSessionHash: string
  createdAt: number
  expiresAt: number
  approved: boolean
}

export interface PublicTransferRequest {
  id: string
  fromAccountId: string
  toAccountId: string
  expiresAt: string
  approved: boolean
}

function targetSessionHash(account: Account): string {
  return createHash('sha256').update(JSON.stringify(account.session)).digest('hex')
}

/** In-memory by design. Consent expires quickly and never survives a plugin restart. */
export class HistoryTransferGate {
  private readonly requests = new Map<string, TransferRequest>()

  constructor(private readonly onChange?: () => void, private readonly now: () => number = Date.now) {}

  authorize(sessionId: string, fromAccountId: string, account: Account): { allowed: boolean; requestId?: string } {
    this.prune()
    const sessionHash = targetSessionHash(account)
    let removedStale = false
    for (const [id, request] of this.requests) {
      if (request.sessionId === sessionId && request.toAccountId === account.id
        && (request.fromAccountId !== fromAccountId || request.targetSessionHash !== sessionHash)) {
        this.requests.delete(id)
        removedStale = true
      }
    }
    const existing = [...this.requests.values()].find(request => request.sessionId === sessionId
      && request.fromAccountId === fromAccountId
      && request.toAccountId === account.id
      && request.targetSessionHash === sessionHash)
    if (existing?.approved) {
      this.requests.delete(existing.id)
      this.onChange?.()
      return { allowed: true }
    }
    if (existing) { if (removedStale) this.onChange?.(); return { allowed: false, requestId: existing.id } }
    while (this.requests.size >= MAX_REQUESTS) {
      const oldest = [...this.requests.values()].sort((a, b) => a.createdAt - b.createdAt)[0]
      if (!oldest) break
      this.requests.delete(oldest.id)
    }
    const createdAt = this.now()
    const request: TransferRequest = {
      id: randomUUID(), sessionId, fromAccountId, toAccountId: account.id,
      targetSessionHash: sessionHash, createdAt,
      expiresAt: createdAt + APPROVAL_TTL_MS, approved: false,
    }
    this.requests.set(request.id, request)
    this.onChange?.()
    return { allowed: false, requestId: request.id }
  }

  confirm(id: string, allow: boolean): void {
    this.prune()
    const request = this.requests.get(id)
    if (!request) throw new Error('会话历史确认已过期或不存在，请在 Harness 中重新发起请求。')
    if (!allow) this.requests.delete(id)
    else request.approved = true
    this.onChange?.()
  }

  list(sessionId?: string): PublicTransferRequest[] {
    this.prune()
    return [...this.requests.values()].filter(r => sessionId === undefined || r.sessionId === sessionId).sort((a, b) => a.createdAt - b.createdAt).map(request => ({
      id: request.id,
      fromAccountId: request.fromAccountId,
      toAccountId: request.toAccountId,
      expiresAt: new Date(request.expiresAt).toISOString(),
      approved: request.approved,
    }))
  }

  private prune(): void {
    const now = this.now()
    let changed = false
    for (const [id, request] of this.requests) {
      if (request.expiresAt <= now) { this.requests.delete(id); changed = true }
    }
    if (changed) this.onChange?.()
  }
}
