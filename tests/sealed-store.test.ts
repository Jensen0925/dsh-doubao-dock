import assert from 'node:assert/strict'
import { test, vi, type TestContext } from 'vitest'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DockStore } from '../src/store.js'
import { sealSecret, unsealSecret } from '../src/sealed-store.js'
import type { DockState, DoubaoSessionSecret } from '../src/types.js'

const faults = vi.hoisted(() => ({ backupUnavailable: false }))
vi.mock('node:fs', async original => {
  const fs = await original<typeof import('node:fs')>()
  return { ...fs, openSync: (path: import('node:fs').PathLike, flags: import('node:fs').OpenMode, mode?: import('node:fs').Mode) => {
    if (faults.backupUnavailable && String(path).includes('state.credential-recovery-')) throw new Error('synthetic backup write failure')
    return fs.openSync(path, flags, mode)
  } }
})

const session: DoubaoSessionSecret = { cookie: 'sessionid=synthetic-sealed-secret; msToken=synthetic-token', userAgent: 'Synthetic Sealed Browser', referer: 'https://www.doubao.com/chat/', capturedAt: '2026-12-06T00:00:00.000Z' }
const model = { id: 'work-5', name: '保留模型', modelItemKey: '5', mode: 'work', source: 'manual', enabled: true, contextWindow: 128000, maxTokens: 8192, images: false, reasoning: true, tools: true, thinking: 'auto' } as const
function scratch(t: TestContext): string {
  const directory = mkdtempSync(join(tmpdir(), 'doubao-sealed-test-'))
  t.onTestFinished(() => { faults.backupUnavailable = false; rmSync(directory, { recursive: true, force: true }) })
  return directory
}
function legacyState(count = 1): Omit<DockState, 'modelRevision' | 'requestBarriers' | 'requestIntents'> {
  const { modelRevision: _revision, requestBarriers: _barriers, requestIntents: _intents, ...state } = new DockStore('/unused-synthetic-sealed-state').snapshot()
  state.accounts = Array.from({ length: count }, (_, index) => ({ id: `legacy-${index}`, label: `旧账号 ${index}`, session, source: 'manual', createdAt: '2026-12-01T00:00:00.000Z', identity: { userId: `legacy-user-${index}` } }))
  state.activeAccountId = state.accounts[0]?.id ?? null
  state.models = [model]
  return state
}

test('saved sessions are sealed, reopen intact, and keep platform-appropriate owner-only key storage', t => {
  const directory = scratch(t), store = new DockStore(directory)
  store.saveSession(session, { userId: 'sealed-user' }, '密封账号', 'manual')
  const disk = readFileSync(store.file, 'utf8')
  assert.doesNotMatch(disk, /synthetic-sealed-secret|synthetic-token|Synthetic Sealed Browser/)
  assert.match(disk, /"sealed": "(?:aes|dpapi):/)
  if (process.platform === 'win32') assert.equal(existsSync(join(directory, 'credentials.key')), false, 'DPAPI does not create an AES key')
  else {
    assert.equal(statSync(join(directory, 'credentials.key')).mode & 0o777, 0o600)
    assert.equal(statSync(store.file).mode & 0o777, 0o600)
  }
  assert.deepEqual(new DockStore(directory).account()?.session, session)
  assert.equal(store.credentialRecovery(), undefined)
})

test('a legacy plaintext state migrates atomically without leaving a plaintext backup or temporary file', t => {
  const directory = scratch(t), file = join(directory, 'state.json'), state = legacyState()
  writeFileSync(file, JSON.stringify(state, null, 2))
  const store = new DockStore(directory)
  assert.deepEqual(store.snapshot(), { ...state, modelRevision: 0, requestBarriers: {}, requestIntents: {} })
  assert.doesNotMatch(readFileSync(file, 'utf8'), /synthetic-sealed-secret|synthetic-token/)
  assert.deepEqual(readdirSync(directory).filter(name => name !== 'state.json' && name !== 'credentials.key'), [])
  assert.deepEqual(new DockStore(directory).snapshot(), { ...state, modelRevision: 0, requestBarriers: {}, requestIntents: {} })
})

test.skipIf(process.platform === 'win32')('opening encrypted data with a missing key never creates a replacement key', t => {
  const directory = scratch(t), sealed = sealSecret(directory, JSON.stringify(session)), keyFile = join(directory, 'credentials.key')
  rmSync(keyFile)
  assert.throws(() => unsealSecret(directory, sealed))
  assert.equal(existsSync(keyFile), false)
})

test.skipIf(process.platform === 'win32')('mixed plaintext and unavailable sealed rows do not create a key during automatic recovery', t => {
  const directory = scratch(t), original = new DockStore(directory)
  original.saveSession(session, { userId: 'sealed-unavailable-user' }, '密封待恢复账号', 'manual')
  const raw = JSON.parse(readFileSync(original.file, 'utf8'))
  raw.accounts.push({ ...raw.accounts[0], id: 'readable-legacy-row', label: '可读旧账号', identity: { userId: 'readable-legacy-user' }, session })
  const bytes = JSON.stringify(raw), keyFile = join(directory, 'credentials.key')
  writeFileSync(original.file, bytes); rmSync(keyFile)
  const recovered = new DockStore(directory)
  assert.deepEqual(recovered.account('readable-legacy-row')?.session, session)
  assert.equal(recovered.credentialRecovery()?.accountCount, 1)
  assert.equal(existsSync(keyFile), false)
  assert.equal(readFileSync(original.file, 'utf8'), bytes, 'leave the original untouched if recovery would require a new key')
  const summary = recovered.credentialRecovery()!
  assert.equal(readFileSync(join(directory, summary.backupFiles[0]), 'utf8'), bytes)
  assert.throws(() => recovered.rename('readable-legacy-row', '后台写入不得重建密钥'))
  assert.throws(() => recovered.activity('models.save', 'success'))
  assert.equal(existsSync(keyFile), false)
  assert.equal(readFileSync(original.file, 'utf8'), bytes)
  assert.equal(recovered.account('readable-legacy-row')?.label, '可读旧账号')
  recovered.saveSession(session, { userId: 'readable-legacy-user' }, '重新登录后迁移', 'manual')
  assert.equal(existsSync(keyFile), true)
  assert.equal(new DockStore(directory).account('readable-legacy-row')?.label, '重新登录后迁移')
  assert.deepEqual(new DockStore(directory).credentialRecovery(), summary)
})

test.skipIf(process.platform === 'win32')('key loss preserves original bytes and settings, exposes safe recovery, and permits matching re-login', t => {
  const directory = scratch(t), original = new DockStore(directory)
  const first = original.saveSession(session, { userId: 'first-private-user-id' }, '第一个账号', 'browser')
  const firstCreatedAt = original.account(first.id)?.createdAt
  const second = original.saveSession({ ...session, cookie: 'sessionid=synthetic-second-secret' }, { userId: 'second-private-user-id' }, '第二个账号', 'manual')
  const profiles = { [first.id]: [{ ...model, enabled: false }], [second.id]: [] }
  original.mutate(draft => { draft.models = [model]; draft.modelProfiles = profiles; draft.autoCheckin = true })
  const bytes = readFileSync(original.file), keyFile = join(directory, 'credentials.key')
  rmSync(keyFile)
  const recovered = new DockStore(directory), summary = recovered.credentialRecovery()!
  assert.equal(recovered.snapshot().accounts.length, 0)
  assert.deepEqual(recovered.snapshot().modelProfiles, profiles)
  assert.deepEqual(recovered.snapshot().models, [model]); assert.equal(recovered.snapshot().autoCheckin, true)
  assert.equal(existsSync(keyFile), false)
  assert.equal(summary.accountCount, 2); assert.equal(summary.pendingBackup, false)
  assert.deepEqual(summary.accounts, [{ id: first.id, label: '第一个账号' }, { id: second.id, label: '第二个账号' }])
  assert.doesNotMatch(JSON.stringify(summary), /private-user-id|sessionid|sealed-secret|Synthetic Sealed Browser/)
  assert.equal(summary.backupFiles.length, 1)
  const backup = join(directory, summary.backupFiles[0])
  assert.deepEqual(readFileSync(backup), bytes); assert.equal(statSync(backup).mode & 0o777, 0o600)
  recovered.activity('models.save', 'success')
  assert.equal(existsSync(keyFile), false, 'background writes must not create a recovery key')
  assert.deepEqual(new DockStore(directory).credentialRecovery(), summary, 'unrelated writes and restarts retain recovery records')
  const renewed = recovered.saveSession({ ...session, cookie: 'sessionid=synthetic-renewed-secret' }, { userId: 'first-private-user-id' }, undefined, 'browser')
  assert.deepEqual(renewed, { id: first.id, updated: true })
  assert.equal(recovered.account(first.id)?.label, '第一个账号'); assert.equal(recovered.account(first.id)?.createdAt, firstCreatedAt)
  assert.deepEqual(recovered.credentialRecovery()?.accounts, [{ id: second.id, label: '第二个账号' }])
  assert.equal(new DockStore(directory).account(first.id)?.session.cookie, 'sessionid=synthetic-renewed-secret')
  assert.deepEqual(new DockStore(directory).snapshot().modelProfiles, profiles)
  assert.deepEqual(readFileSync(backup), bytes, 'successful re-login must not alter the original quarantine')
})

for (const kind of ['mismatch', 'malformed'] as const) test.skipIf(process.platform === 'win32')(`${kind} key is not changed while loading and explicit import restores the original account id`, t => {
  const directory = scratch(t), original = new DockStore(directory)
  const account = original.saveSession(session, { userId: 'import-recovery-user' }, '原账号', 'manual')
  const key = kind === 'mismatch' ? randomBytes(32) : Buffer.from('synthetic-invalid-key'), keyFile = join(directory, 'credentials.key')
  writeFileSync(keyFile, key)
  const recovered = new DockStore(directory)
  assert.deepEqual(readFileSync(keyFile), key, 'a failed read cannot rotate an existing key')
  const result = recovered.importAccounts([{ label: '恢复的账号', identity: { userId: 'import-recovery-user' }, session: { ...session, cookie: 'sessionid=synthetic-imported-secret' } }])
  assert.deepEqual(result, { added: 0, updated: 1, changedSessionIds: [account.id] })
  assert.equal(recovered.credentialRecovery(), undefined)
  assert.equal(new DockStore(directory).account(account.id)?.session.cookie, 'sessionid=synthetic-imported-secret')
  if (kind === 'malformed') {
    const archivedKey = readdirSync(directory).find(name => name.startsWith('credentials.key-recovery-'))!
    assert.deepEqual(readFileSync(join(directory, archivedKey)), key)
  }
})

test('a tampered account is quarantined without discarding readable accounts or making the store unavailable', t => {
  const directory = scratch(t), original = new DockStore(directory)
  const damaged = original.saveSession(session, { userId: 'tampered-user' }, '损坏账号', 'manual')
  const valid = original.saveSession({ ...session, cookie: 'sessionid=synthetic-valid-account' }, { userId: 'valid-user' }, '正常账号', 'manual')
  const raw = JSON.parse(readFileSync(original.file, 'utf8'))
  const encoded = raw.accounts[0].session.sealed as string, colon = encoded.indexOf(':'), payload = Buffer.from(encoded.slice(colon + 1), 'base64')
  payload[payload.length - 1] ^= 1
  raw.accounts[0].session.sealed = encoded.slice(0, colon + 1) + payload.toString('base64')
  const bytes = JSON.stringify(raw)
  writeFileSync(original.file, bytes)
  const recovered = new DockStore(directory), summary = recovered.credentialRecovery()!
  assert.equal(recovered.account(damaged.id), undefined)
  assert.equal(recovered.account(valid.id)?.session.cookie, 'sessionid=synthetic-valid-account')
  assert.deepEqual(summary.accounts, [{ id: damaged.id, label: '损坏账号' }])
  assert.equal(readFileSync(join(directory, summary.backupFiles[0]), 'utf8'), bytes)
  assert.equal(new DockStore(directory).account(valid.id)?.session.cookie, 'sessionid=synthetic-valid-account')
})

test.skipIf(process.platform === 'win32')('a failed quarantine write leaves original state intact and blocks replacement until a durable backup succeeds', t => {
  const directory = scratch(t), original = new DockStore(directory)
  const account = original.saveSession(session, { userId: 'backup-retry-user' }, '待恢复账号', 'manual')
  const bytes = readFileSync(original.file), keyFile = join(directory, 'credentials.key')
  rmSync(keyFile); faults.backupUnavailable = true
  const recovered = new DockStore(directory)
  assert.equal(recovered.credentialRecovery()?.pendingBackup, true)
  assert.deepEqual(recovered.credentialRecovery()?.backupFiles, [])
  assert.deepEqual(readFileSync(original.file), bytes); assert.equal(existsSync(keyFile), false)
  assert.throws(() => recovered.saveSession(session, { userId: 'backup-retry-user' }, undefined, 'manual'), /synthetic backup write failure/)
  assert.deepEqual(readFileSync(original.file), bytes); assert.equal(existsSync(keyFile), false)
  faults.backupUnavailable = false
  assert.deepEqual(recovered.saveSession(session, { userId: 'backup-retry-user' }, undefined, 'manual'), { id: account.id, updated: true })
  assert.equal(recovered.credentialRecovery(), undefined)
  const backups = readdirSync(directory).filter(name => name.startsWith('state.credential-recovery-'))
  assert.equal(backups.length, 1); assert.deepEqual(readFileSync(join(directory, backups[0])), bytes)
  assert.deepEqual(new DockStore(directory).account(account.id)?.session, session)
})

test('legacy states below the logical 4 MB cap remain writable when sealing expands disk size past 4 MB', t => {
  const directory = scratch(t), state = legacyState(22)
  const query = Object.fromEntries(Array.from({ length: 75 }, (_, index) => [`q${index}`, 'a'.repeat(2048)]))
  for (const account of state.accounts) account.session = { ...session, query }
  const file = join(directory, 'state.json'), plaintext = JSON.stringify(state, null, 2)
  assert.ok(Buffer.byteLength(plaintext) < 4_000_000)
  writeFileSync(file, plaintext)
  const store = new DockStore(directory)
  assert.ok(statSync(file).size > 4_000_000)
  assert.doesNotMatch(readFileSync(file, 'utf8'), /synthetic-sealed-secret/)
  store.rename('legacy-0', '仍可写入')
  store.activity('models.save', 'success')
  assert.equal(new DockStore(directory).account('legacy-0')?.label, '仍可写入')
  assert.equal(new DockStore(directory).snapshot().accounts.length, 22)
})

test('the logical cap still rejects oversized mutations without changing memory or encrypted disk state', t => {
  const directory = scratch(t), store = new DockStore(directory)
  store.saveSession(session, { userId: 'size-limit-user' }, '保留账号', 'manual')
  const before = store.snapshot(), bytes = readFileSync(store.file)
  // Each field and session is valid on its own. Only their combined size exceeds 4 MB.
  const query = Object.fromEntries(Array.from({ length: 80 }, (_, index) => [`q${index}`, 'a'.repeat(2048)]))
  const { accounts } = legacyState(25)
  for (const account of accounts) account.session = { ...session, query }
  assert.throws(() => store.mutate(draft => { draft.accounts.push(...accounts) }), /4 MB/)
  assert.deepEqual(store.snapshot(), before); assert.deepEqual(readFileSync(store.file), bytes)
})

test('disk reads are bounded independently of the logical plaintext cap', t => {
  const directory = scratch(t), file = join(directory, 'state.json'), bytes = Buffer.alloc(6_000_001, 32)
  writeFileSync(file, bytes)
  assert.throws(() => new DockStore(directory), /配置无法读取/)
  assert.deepEqual(readFileSync(file), bytes)
})
