import { chmodSync, closeSync, fstatSync, fsyncSync, openSync, readSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { dirname, join } from 'node:path'

/** The replacement is visible, but its directory entry could not be flushed. */
export class AtomicReplaceCommittedError extends Error {
  readonly committed = true
  constructor(cause: unknown) { super('本机数据已替换，但无法确认持久化完成，请检查存储后再继续。', { cause }); this.name = 'AtomicReplaceCommittedError' }
}

/** Caller owns the directory. Flush contents before replacement and metadata after it. */
export function atomicReplaceUtf8File(path: string, text: string): void {
  const directory = dirname(path), temporary = join(directory, `.dock-write-${randomUUID()}.tmp`)
  let renamed = false
  try {
    const fd = openSync(temporary, 'wx', 0o600)
    try { writeFileSync(fd, text, 'utf8'); fsyncSync(fd) } finally { closeSync(fd) }
    chmodSync(temporary, 0o600)
    renameSync(temporary, path)
    renamed = true
    if (process.platform !== 'win32') {
      const directoryFd = openSync(directory, 'r')
      try { fsyncSync(directoryFd) } finally { closeSync(directoryFd) }
    }
  } catch (error) {
    if (renamed) throw new AtomicReplaceCommittedError(error)
    throw error
  } finally {
    try { rmSync(temporary, { force: true }) } catch { /* Keep the original commit result. */ }
  }
}

/** Bound the actual read on one descriptor, including files that grow after stat. */
export function readBoundedUtf8File(path: string, maxBytes: number): string {
  const fd = openSync(path, 'r')
  try {
    const stat = fstatSync(fd)
    if (!stat.isFile() || stat.size > maxBytes) throw new Error('File exceeds the byte limit or is not a regular file.')
    const buffer = Buffer.allocUnsafe(maxBytes + 1)
    let size = 0, count: number
    do {
      count = readSync(fd, buffer, size, buffer.length - size, null)
      size += count
    } while (count && size < buffer.length)
    if (size > maxBytes) throw new Error('File exceeds the byte limit.')
    // A replacement character inside an identifier would silently change its owner.
    return new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, size))
  } finally { closeSync(fd) }
}
