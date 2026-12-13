import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, vi, type TestContext } from 'vitest'
import { FileConversationStore } from '../src/conversations.js'
import { DockStore } from '../src/store.js'

const faults = vi.hoisted(() => ({ staleSize: false, shortReads: false }))
vi.mock('node:fs', async original => {
  const fs = await original<typeof import('node:fs')>()
  return {
    ...fs,
    statSync: (...args: Parameters<typeof fs.statSync>) => {
      const stat = fs.statSync(...args)
      if (faults.staleSize && stat) stat.size = 1
      return stat
    },
    fstatSync: (...args: Parameters<typeof fs.fstatSync>) => {
      const stat = fs.fstatSync(...args)
      if (faults.staleSize) stat.size = 1
      return stat
    },
    readSync: (fd: number, buffer: NodeJS.ArrayBufferView, offset: number, length: number, position: number | null) =>
      fs.readSync(fd, buffer, offset, faults.shortReads ? Math.min(length, 7) : length, position),
  }
})

function scratch(t: TestContext): string {
  const directory = mkdtempSync(join(tmpdir(), 'doubao-file-boundaries-'))
  t.onTestFinished(() => {
    faults.staleSize = false; faults.shortReads = false
    rmSync(directory, { recursive: true, force: true })
  })
  return directory
}

test.for(['state', 'conversations'] as const)('%s enforces bytes actually read even when file metadata is stale', (kind, t) => {
  const directory = scratch(t)
  const limit = kind === 'state' ? 6_000_000 : 4_000_000
  const content = JSON.stringify(kind === 'state' ? new DockStore(directory).snapshot() : { version: 1, bindings: [] })
  const bytes = content + ' '.repeat(limit + 1 - Buffer.byteLength(content))
  const file = join(directory, kind === 'state' ? 'state.json' : 'conversation-bindings.json')
  writeFileSync(file, bytes)
  faults.staleSize = true
  assert.throws(() => kind === 'state' ? new DockStore(directory) : new FileConversationStore(directory), /无法读取/)
  assert.equal(readFileSync(file, 'utf8'), bytes, 'a rejected read must preserve the original data')
})

test('short filesystem reads preserve complete UTF-8 conversation bindings', t => {
  const directory = scratch(t), file = join(directory, 'conversation-bindings.json')
  const bytes = JSON.stringify({ version: 1, bindings: [{ sessionId: '中文会话', accountId: '账号', userId: '用户', conversation: { conversationId: 'thread-1' } }] })
  writeFileSync(file, bytes)
  faults.shortReads = true
  const store = new FileConversationStore(directory)
  const account = { id: '账号', identity: { userId: '用户' } } as Parameters<FileConversationStore['get']>[1]
  assert.deepEqual(store.get('中文会话', account), { conversationId: 'thread-1' })
  assert.equal(readFileSync(file, 'utf8'), bytes)
})

test.for(['state', 'conversations'] as const)('%s rejects malformed UTF-8 instead of silently changing identifiers', (kind, t) => {
  const directory = scratch(t)
  const file = join(directory, kind === 'state' ? 'state.json' : 'conversation-bindings.json')
  const state = kind === 'state' ? { ...new DockStore(directory).snapshot(), activities: [
    { action: 'models.save', status: 'success', id: 'identifier', time: '2026-12-01T00:00:00Z' },
  ] } : { version: 1, bindings: [{ accountId: 'account', sessionId: 'identifier', conversation: { conversationId: 'cloud' } }] }
  const bytes = Buffer.from(JSON.stringify(state))
  bytes[bytes.indexOf('identifier')] = 0xff
  writeFileSync(file, bytes)
  assert.throws(() => kind === 'state' ? new DockStore(directory) : new FileConversationStore(directory), /无法读取/)
  assert.deepEqual(readFileSync(file), bytes)
})
