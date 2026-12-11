import { test, afterEach } from 'vitest'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtemp, mkdir, readFile, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { taskWorkspaceOperationsToDshCalls } from '../src/doubao/tools.js'

const runCodeTool = [{ type: 'function', function: {
  name: 'run_code',
  parameters: { type: 'object', properties: { code: { type: 'string' } }, required: ['code'], additionalProperties: false },
} }]
const bashTool = [{ type: 'function', function: {
  name: 'bash',
  parameters: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'], additionalProperties: false },
} }]

const originalCwd = process.cwd()
afterEach(() => { process.chdir(originalCwd) })

test('generated run_code refuses existing symlink components before writing', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-tool-root-'))
  const outside = await mkdtemp(join(tmpdir(), 'dsh-tool-outside-'))
  try {
    await mkdir(join(root, 'dir'))
    await symlink(outside, join(root, 'dir', 'link'))
    const mapped = taskWorkspaceOperationsToDshCalls({ operations: [
      { type: 'write_file', path: 'dir/link/escaped.txt', content: 'must not escape' },
    ] }, runCodeTool)
    assert.equal(mapped.calls.length, 1)
    const { code } = JSON.parse(mapped.calls[0]!.arguments) as { code: string }
    const executable = code
      .replace('const fs = await import("node:fs/promises")', 'const fs = fsModule')
      .replace('const path = await import("node:path")', 'const path = pathModule')
    const fsModule = await import('node:fs/promises')
    const pathModule = await import('node:path')
    process.chdir(root)
    await assert.rejects(
      async () => new Function('fsModule', 'pathModule', `return (async () => {${executable}\n})()`)(fsModule, pathModule),
      /symbolic link/,
    )
    await assert.rejects(readFile(join(outside, 'escaped.txt')))
  } finally {
    await rm(root, { recursive: true, force: true })
    await rm(outside, { recursive: true, force: true })
  }
})

test.skipIf(process.platform === 'win32')('generated Bash guards stop mkdir or touch at existing symlink components', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-tool-root-'))
  const outside = await mkdtemp(join(tmpdir(), 'dsh-tool-outside-'))
  try {
    await mkdir(join(root, 'dir'))
    await symlink(outside, join(root, 'dir', 'link'))
    const mapped = taskWorkspaceOperationsToDshCalls({ operations: [
      { type: 'ensure_dir', path: 'dir/link/escaped' },
      { type: 'ensure_file', path: 'dir/link/escaped.txt' },
    ] }, bashTool)
    assert.equal(mapped.calls.length, 1)
    const { command } = JSON.parse(mapped.calls[0]!.arguments) as { command: string }
    process.chdir(root)
    const result = spawnSync('/bin/sh', ['-c', command], { cwd: root, encoding: 'utf8' })
    assert.notEqual(result.status, 0)
    await assert.rejects(readFile(join(outside, 'escaped.txt')))
  } finally {
    await rm(root, { recursive: true, force: true })
    await rm(outside, { recursive: true, force: true })
  }
})
