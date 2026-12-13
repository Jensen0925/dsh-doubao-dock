/**
 * Stop relaying sustained, repetitive reasoning without cancelling the upstream
 * turn: a useful answer or tool call may still follow the repeated thoughts.
 *
 * Repetition is measured by the character weight of distinct non-empty lines
 * in a bounded tail, rather than by a natural language's character vocabulary.
 * Detection follows the TRAE-channel guard in dsh-our-free-model (MIT), as
 * credited by the reviewed PR #6 implementation.
 */
const DEFAULT_WINDOW_CHARS = 3000
const DEFAULT_MAX_DISTINCT_CHAR_RATIO = 0.35
const DEFAULT_MIN_LINES = 40
const DEFAULT_MIN_LOOP_CHARS = 2000

export interface ThinkingLoopGuardOptions {
  windowChars?: number
  /** Character weight of distinct lines divided by all non-empty lines. */
  maxDistinctCharRatio?: number
  minLines?: number
  minLoopChars?: number
}

export interface ThinkingLoopDiagnostics {
  observedChars: number
  lines: number
  distinctLines: number
  distinctCharRatio: number
  runChars: number
}

export interface ThinkingLoopGuard {
  /** Returns true once, when the repetitive tail passes the sustained floor. */
  observe(delta: string): boolean
  readonly detected: boolean
  readonly diagnostics: ThinkingLoopDiagnostics | undefined
}

/** Unset means enabled; explicit falsy spellings let callers opt out. */
export function thinkingGuardEnabled(raw: string | undefined = process.env.DOUBAO_DOCK_THINKING_GUARD): boolean {
  if (raw === undefined) return true
  return !['0', 'false', 'no', 'off'].includes(raw.trim().toLowerCase())
}

export function createThinkingLoopGuard(options: ThinkingLoopGuardOptions = {}): ThinkingLoopGuard {
  const windowChars = options.windowChars ?? DEFAULT_WINDOW_CHARS
  const maxRatio = options.maxDistinctCharRatio ?? DEFAULT_MAX_DISTINCT_CHAR_RATIO
  const minLines = options.minLines ?? DEFAULT_MIN_LINES
  const minLoopChars = options.minLoopChars ?? DEFAULT_MIN_LOOP_CHARS
  let tail = ''
  let observedChars = 0
  let runChars = 0
  let trailingSpace = true
  let hit: ThinkingLoopDiagnostics | undefined

  return {
    get detected(): boolean { return hit !== undefined },
    get diagnostics(): ThinkingLoopDiagnostics | undefined { return hit },
    observe(delta: string): boolean {
      if (hit || delta === '') return false
      observedChars += delta.length
      tail = (tail + delta).slice(-windowChars)
      const lines = tail.split(/\r\n?|\n/).map(line => line.trim()).filter(Boolean)
      const unique = new Set(lines)
      const totalChars = lines.reduce((sum, line) => sum + line.length, 0)
      const distinctChars = [...unique].reduce((sum, line) => sum + line.length, 0)
      const ratio = totalChars === 0 ? 1 : distinctChars / totalChars
      if (lines.length < minLines || ratio >= maxRatio) {
        runChars = 0
        trailingSpace = true
        return false
      }
      // Count a separator once, even if blank lines or indentation span
      // several chunks after a short repeated passage.
      runChars += delta.replace(/\s+/g, ' ').length - (trailingSpace && /^\s/.test(delta) ? 1 : 0)
      trailingSpace = /\s$/.test(delta)
      if (runChars < minLoopChars) return false
      hit = { observedChars, lines: lines.length, distinctLines: unique.size, distinctCharRatio: ratio, runChars }
      return true
    },
  }
}
