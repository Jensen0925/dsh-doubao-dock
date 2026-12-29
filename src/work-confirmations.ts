import { randomUUID } from 'node:crypto'

export interface WorkNotice {
  label: string
  title?: string
  environment?: string
}

export type WorkDecision = 'handled' | 'stop' | 'expired' | 'unavailable'
export type WaitForUser = (notice: WorkNotice, signal: AbortSignal) => Promise<WorkDecision>

interface Pending {
  session: string
  accountId: string
  view: WorkNotice & { id: string; expiresAt: string }
  finish: (result: WorkDecision) => void
}

/** Ephemeral notifications only. The official client remains the authority for upstream actions. */
export class WorkConfirmations {
  private readonly pending = new Map<string, Pending>()
  private readonly viewers = new Map<string, { accountId: string; seen: number }>()

  list(session: string, accountId: string | null) {
    const now = Date.now()
    for (const [key, viewer] of this.viewers) if (now - viewer.seen > 10_000) this.viewers.delete(key)
    this.viewers.delete(session)
    if (accountId) {
      if (this.viewers.size >= 128) this.viewers.delete(this.viewers.keys().next().value!)
      this.viewers.set(session, { accountId, seen: now })
    }
    const views = []
    for (const item of this.pending.values()) {
      if (Date.parse(item.view.expiresAt) <= now) item.finish('expired')
      else if (item.session === session && item.accountId === accountId) views.push({ ...item.view })
    }
    return views
  }

  wait(session: string, accountId: string, notice: WorkNotice, signal: AbortSignal): Promise<WorkDecision> {
    signal.throwIfAborted()
    const now = Date.now()
    // Older clients and non-interactive hosts must keep the immediate fallback.
    const viewer = this.viewers.get(session)
    if (viewer?.accountId !== accountId || now - viewer.seen > 10_000 || this.pending.size >= 64) return Promise.resolve('unavailable')
    const id = randomUUID(), ttl = 300_000
    const view = { id, label: notice.label, title: notice.title, environment: notice.environment, expiresAt: new Date(now + ttl).toISOString() }
    return new Promise(resolve => {
      const abort = () => finish('stop')
      const finish = (decision: WorkDecision) => {
        clearTimeout(timer)
        signal.removeEventListener('abort', abort)
        this.pending.delete(id)
        resolve(decision)
      }
      const timer = setTimeout(() => finish('expired'), ttl)
      timer.unref?.()
      this.pending.set(id, { session, accountId, view, finish })
      signal.addEventListener('abort', abort, { once: true })
    })
  }

  answer(session: string, accountId: string | null, id: string, action: 'handled' | 'stop'): boolean {
    const row = this.pending.get(id)
    if (!row || row.session !== session || row.accountId !== accountId) return false
    if (Date.parse(row.view.expiresAt) <= Date.now()) { row.finish('expired'); return false }
    row.finish(action)
    return true
  }

  cancel(accountId?: string) {
    for (const item of this.pending.values()) if (!accountId || item.accountId === accountId) item.finish('stop')
    for (const [key, viewer] of this.viewers) if (!accountId || viewer.accountId === accountId) this.viewers.delete(key)
  }
}
