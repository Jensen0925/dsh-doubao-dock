import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { BridgeStartupError, DEFAULT_BRIDGE_CONFIRM_TIMEOUT_MS, discoverClientExe, ensureBridge, forgetBridgeAttempts, launchClient } from '../src/doubao/bridge.js'

const native = vi.hoisted(() => ({ execFile: vi.fn(), spawn: vi.fn(), existsSync: vi.fn(), delay: vi.fn() }))
vi.mock('node:child_process', () => ({ execFile: native.execFile, spawn: native.spawn }))
vi.mock('node:fs', () => ({ existsSync: native.existsSync }))
vi.mock('node:timers/promises', () => ({ setTimeout: native.delay }))
const env = { DOUBAO_DOCK_CLIENT_PATH: '/fixture/Doubao' }
const restart = '退出并重启（带调试端口）'
const manual = '我自己手动退出'
let running: boolean, runningName: string, portOpen: boolean, quits: number, forceQuits: number, promptResult: string, quitWorks: boolean
let clientWindowHandles: unknown
let clientWindowHandlesAtForce: number[] | undefined
let onPrompt: (() => void) | undefined
let targetWaits: number
let fetcher: ReturnType<typeof vi.fn>
beforeEach(() => {
  vi.resetAllMocks()
  forgetBridgeAttempts()
  running = false; runningName = 'Doubao'; portOpen = false; quits = 0; forceQuits = 0; promptResult = manual; quitWorks = true; targetWaits = 0; onPrompt = undefined
  clientWindowHandles = [0, 0]
  clientWindowHandlesAtForce = undefined
  native.existsSync.mockReturnValue(true)
  native.delay.mockImplementation(async (_ms, _value, options) => { options?.signal?.throwIfAborted() })
  native.spawn.mockImplementation(() => { portOpen = true; return Object.assign(new EventEmitter(), { unref: vi.fn() }) })
  native.execFile.mockImplementation((file: string, args: string[], options: { signal?: AbortSignal }, callback: (error: Error | null, stdout?: string, stderr?: string) => void) => {
    options.signal?.throwIfAborted()
    if (file === 'pgrep') return callback(running ? null : Object.assign(new Error('no process'), { code: 1 }), '')
    if (file === 'tasklist') return callback(null, running ? `${runningName}.exe 123` : '')
    if (file === 'osascript' && args[1]?.includes('display dialog')) { onPrompt?.(); return callback(null, promptResult) }
    if (file === 'powershell.exe' && args.at(-1)?.includes('ShowDialog')) { onPrompt?.(); return callback(null, promptResult === restart ? 'restart' : '') }
    if ((file === 'osascript' && args[1]?.includes('to quit')) || file === 'pkill' || (file === 'powershell.exe' && args.at(-1)?.includes('CloseMainWindow'))) { quits++; if (quitWorks) running = false; return callback(null, '') }
    if (file === 'powershell.exe' && args.at(-1)?.includes('ConvertTo-Json')) {
      if (clientWindowHandles instanceof Error) return callback(clientWindowHandles)
      const names = args.at(-1)?.match(/Get-Process -Name ([A-Za-z,]+)/)?.[1].split(',') ?? []
      return callback(null, JSON.stringify(running && names.includes(runningName) ? clientWindowHandles : []))
    }
    if (file === 'powershell.exe' && args.at(-1)?.includes('Stop-Process -Force')) {
      const names = args.at(-1)?.match(/Get-Process -Name ([A-Za-z,]+)/)?.[1].split(',') ?? []
      if (!running || !names.includes(runningName)) return callback(null, '')
      if (args.at(-1)?.includes('MainWindowHandle') && clientWindowHandlesAtForce?.some(handle => handle !== 0)) return callback(null, '')
      forceQuits++; running = false; return callback(null, 'stopped')
    }
    return callback(Object.assign(new Error('missing command'), { code: 'ENOENT' }), '')
  })
  fetcher = vi.fn(async (input: string) => {
    if (input.endsWith('/json/version')) {
      if (!portOpen) throw new Error('connection refused')
      return Response.json({ Browser: 'Doubao' })
    }
    if (input.endsWith('/json/list')) return Response.json(targetWaits-- > 0 ? [] : [{ type: 'page', url: 'doubao://doubao-chat', webSocketDebuggerUrl: 'ws://127.0.0.1/chat' }])
    throw new Error('unexpected URL')
  })
  vi.stubGlobal('fetch', fetcher)
})
afterEach(() => vi.unstubAllGlobals())

function commands() { return native.execFile.mock.calls.map(([file, args]) => `${file} ${args.join(' ')}`) }

const nativeDialogs = [
  { platform: 'darwin', command: 'osascript', marker: 'display dialog' },
  { platform: 'win32', command: 'powershell.exe', marker: 'ShowDialog' },
  { platform: 'linux', command: 'zenity', marker: '--question' },
  { platform: 'linux', command: 'kdialog', marker: '--yesno' },
] as const

test.each(nativeDialogs.flatMap(dialog => [
  { ...dialog, kind: 'killed', fields: { killed: true, signal: 'SIGTERM' } },
  { ...dialog, kind: 'ETIMEDOUT', fields: { code: 'ETIMEDOUT' } },
]))('$command confirmation timeout ($kind) stops before quitting or starting the client', async ({ platform, command, marker, fields }) => {
  running = true
  const original = native.execFile.getMockImplementation()!
  let prompted = false
  native.execFile.mockImplementation((file, args, options, callback) => {
    if (file === command && args.some((arg: string) => arg.includes(marker))) {
      prompted = true
      assert.equal(options.timeout, 120_000)
      return callback(Object.assign(new Error('confirmation timed out'), fields))
    }
    return original(file, args, options, callback)
  })
  await assert.rejects(launchClient(9444, platform, env), error => {
    assert.ok(error instanceof BridgeStartupError)
    assert.equal(error.code, 'BRIDGE_RESTART_REQUIRED')
    assert.match(error.message, /120 秒内确认重启豆包/)
    assert.match(error.message, /本轮未发送聊天请求/)
    assert.match(error.message, /完全退出豆包后重试/)
    return true
  })
  assert.equal(prompted, true)
  assert.equal(running, true)
  assert.equal(quits, 0)
  expect(native.spawn).not.toHaveBeenCalled()
  expect(native.existsSync).not.toHaveBeenCalled()
})

test('the restart confirmation timeout is configurable and reported in seconds', async () => {
  running = true
  const original = native.execFile.getMockImplementation()!
  native.execFile.mockImplementation((file, args, options, callback) => {
    if (file === 'osascript' && args[1]?.includes('display dialog')) {
      assert.equal(options.timeout, 45_000)
      return callback(Object.assign(new Error('confirmation timed out'), { killed: true }))
    }
    return original(file, args, options, callback)
  })
  await assert.rejects(launchClient(9444, 'darwin', env, { confirmTimeoutMs: 45_000 }), error => {
    assert.ok(error instanceof BridgeStartupError)
    assert.equal(error.code, 'BRIDGE_RESTART_REQUIRED')
    assert.match(error.message, /45 秒内确认重启豆包/)
    return true
  })
  assert.equal(DEFAULT_BRIDGE_CONFIRM_TIMEOUT_MS, 120_000)
})

test.each(nativeDialogs)('cancelling a pending $command confirmation preserves AbortError and leaves the client running', async ({ platform, command, marker }) => {
  running = true
  const controller = new AbortController()
  const original = native.execFile.getMockImplementation()!
  let cancelPrompt!: () => void
  native.execFile.mockImplementation((file, args, options, callback) => {
    if (file === command && args.some((arg: string) => arg.includes(marker))) {
      assert.equal(options.timeout, 120_000)
      cancelPrompt = () => {
        controller.abort()
        callback(Object.assign(new Error('confirmation cancelled'), { name: 'AbortError', killed: true }))
      }
      return
    }
    return original(file, args, options, callback)
  })
  const pending = launchClient(9444, platform, env, { signal: controller.signal })
  await vi.waitUntil(() => Boolean(cancelPrompt))
  cancelPrompt()
  await assert.rejects(pending, { name: 'AbortError' })
  assert.equal(running, true)
  assert.equal(quits, 0)
  expect(native.spawn).not.toHaveBeenCalled()
  expect(native.existsSync).not.toHaveBeenCalled()
})

test('an open debugging port is reused before executable discovery or process probes', async () => {
  portOpen = true; targetWaits = 2
  native.existsSync.mockReturnValue(false)
  assert.equal(await launchClient(9444, 'darwin', env), true)
  assert.equal(fetcher.mock.calls[0]?.[0], 'http://127.0.0.1:9444/json/version')
  assert.equal(fetcher.mock.calls.filter(([url]) => url.endsWith('/json/list')).length, 3)
  expect(native.existsSync).not.toHaveBeenCalled()
  expect(native.execFile).not.toHaveBeenCalled()
  expect(native.spawn).not.toHaveBeenCalled()
})

test.each([true, false])('a target loading during the last startup wait is observed (existing port: %s)', async existingPort => {
  portOpen = existingPort; targetWaits = 30
  assert.equal(await launchClient(9444, 'darwin', env), true)
  assert.equal(fetcher.mock.calls.filter(([url]) => url.endsWith('/json/list')).length, 31)
  assert.equal(native.delay.mock.calls.length, 30)
  assert.equal(native.spawn.mock.calls.length, existingPort ? 0 : 1)
})

test('cancellation as the final startup wait completes prevents a late ready result', async () => {
  portOpen = true; targetWaits = 30
  const controller = new AbortController()
  let waits = 0
  native.delay.mockImplementation(async () => { if (++waits === 30) controller.abort() })
  await assert.rejects(launchClient(9444, 'darwin', env, { signal: controller.signal }), { name: 'AbortError' })
  assert.equal(fetcher.mock.calls.filter(([url]) => url.endsWith('/json/list')).length, 30)
  expect(native.execFile).not.toHaveBeenCalled()
  expect(native.spawn).not.toHaveBeenCalled()
})

test('a stopped client launches on loopback with the configured debugging port', async () => {
  assert.equal(await launchClient(9444, 'darwin', env), true)
  expect(native.spawn).toHaveBeenCalledExactlyOnceWith(env.DOUBAO_DOCK_CLIENT_PATH, expect.arrayContaining(['--remote-debugging-address=127.0.0.1', '--remote-debugging-port=9444']), expect.objectContaining({ shell: false, detached: true }))
  assert.equal(native.spawn.mock.calls[0][1].some((arg: string) => arg.startsWith('--remote-allow-origins')), false)
  assert.equal(quits, 0)
  assert.equal(commands().some(command => command.includes('display dialog')), false)
})

test('Windows launches the stopped D: Work client when only part of the registry query succeeds (#28)', async () => {
  const root = 'D:\\Program Files\\DoubaoWork'
  const executable = `${root}\\app\\DoubaoWork.exe`
  native.existsSync.mockImplementation((path: string) => path === executable || path === `${root}\\DoubaoWork.exe`)
  const original = native.execFile.getMockImplementation()!
  native.execFile.mockImplementation((file, args, options, callback) => {
    if (file === 'powershell.exe' && args.at(-1)?.includes('Get-ItemProperty')) {
      const stdout = `DoubaoWork|"${root}\\icon.ico"\r\nDoubaoWork|"${root}\\uninstall.exe"\r\n`
      return callback(Object.assign(new Error('missing HKLM key'), { code: 1 }), stdout, '')
    }
    return original(file, args, options, callback)
  })
  assert.equal(await launchClient(9222, 'win32', { DOUBAO_DOCK_BRIDGE_RESTART: '1' }, { interactive: false }), true)
  expect(native.spawn).toHaveBeenCalledExactlyOnceWith(executable, ['--remote-debugging-address=127.0.0.1', '--remote-debugging-port=9222'], expect.objectContaining({ shell: false }))
})

test('Windows discovers a running client installed on a non-system drive', async () => {
  const executable = 'D:\\Program Files (x86)\\Doubao\\app\\Doubao.exe'
  native.existsSync.mockImplementation((value: string) => value === executable)
  native.execFile.mockImplementation((file: string, args: string[], _options, callback) => {
    if (file === 'powershell.exe' && args.at(-1)?.includes('Get-Process -Name Doubao')) return callback(null, `${executable}\r\n`)
    return callback(Object.assign(new Error('missing command'), { code: 'ENOENT' }), '')
  })
  assert.equal(await discoverClientExe('win32', {}), executable)
})

test('Windows discovers DoubaoWork.exe from a running process on a custom drive', async () => {
  const executable = 'D:\\应用程序\\豆包 工作\\app\\DoubaoWork.exe'
  native.existsSync.mockImplementation((value: string) => value === executable)
  native.execFile.mockImplementation((file: string, args: string[], _options, callback) => {
    if (file !== 'powershell.exe') return callback(Object.assign(new Error('missing command'), { code: 'ENOENT' }), '')
    const command = args.at(-1) ?? ''
    if (command.includes('Get-Process')) {
      assert.match(command, /Get-Process -Name DoubaoWork,Doubao/)
      assert.match(command, /Sort-Object .*ProcessName -eq 'DoubaoWork'/)
      return callback(null, `${executable}\r\nC:\\Program Files\\Doubao\\app\\Doubao.exe\r\n`)
    }
    return callback(Object.assign(new Error('unexpected PowerShell command'), { code: 'ENOENT' }), '')
  })
  assert.equal(await discoverClientExe('win32', {}), executable)
})

test('Windows falls back to Program Files roots when no running client is available', async () => {
  const executable = 'C:\\Program Files\\Doubao\\app\\Doubao.exe'
  native.existsSync.mockImplementation((value: string) => value === executable)
  native.execFile.mockImplementation((_file, _args, _options, callback) => callback(Object.assign(new Error('missing command'), { code: 'ENOENT' }), ''))
  assert.equal(await discoverClientExe('win32', { ProgramFiles: 'C:\\Program Files' }), executable)
})

test('Windows Program Files fallback finds DoubaoWork before the old client', async () => {
  const executable = 'E:\\Apps\\DoubaoWork\\app\\DoubaoWork.exe'
  native.existsSync.mockImplementation((value: string) => value === executable)
  native.execFile.mockImplementation((_file, _args, _options, callback) => callback(Object.assign(new Error('missing command'), { code: 'ENOENT' }), ''))
  assert.equal(await discoverClientExe('win32', { ProgramFiles: 'E:\\Apps' }), executable)
})

test('Windows follows the uninstall record when the client is closed on a custom drive', async () => {
  const executable = 'D:\\Program Files (x86)\\Doubao\\app\\Doubao.exe'
  native.existsSync.mockImplementation((value: string) => value === executable)
  native.execFile.mockImplementation((file: string, args: string[], _options, callback) => {
    if (file !== 'powershell.exe') return callback(Object.assign(new Error('missing command'), { code: 'ENOENT' }), '')
    const command = args.at(-1) ?? ''
    if (command.includes('Get-Process -Name Doubao')) return callback(Object.assign(new Error('no process'), { code: 'ENOENT' }), '')
    if (command.includes('Get-ItemProperty')) return callback(null, '"D:\\Program Files (x86)\\Doubao\\icon.ico"\r\n"D:\\Program Files (x86)\\Doubao\\uninstall.exe"\r\n')
    return callback(Object.assign(new Error('missing command'), { code: 'ENOENT' }), '')
  })
  assert.equal(await discoverClientExe('win32', {}), executable)
})

test('Windows queries all three DoubaoWork uninstall locations and resolves Chinese install paths', async () => {
  const executable = 'D:\\应用程序\\豆包 工作\\app\\DoubaoWork.exe'
  let registryScript = ''
  native.existsSync.mockImplementation((value: string) => value === executable)
  native.execFile.mockImplementation((file: string, args: string[], _options, callback) => {
    if (file !== 'powershell.exe') return callback(Object.assign(new Error('missing command'), { code: 'ENOENT' }), '')
    const command = args.at(-1) ?? ''
    if (command.includes('Get-Process')) return callback(Object.assign(new Error('no process'), { code: 'ENOENT' }), '')
    if (command.includes('Get-ItemProperty')) {
      registryScript = command
      assert.ok(command.includes('HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\DoubaoWork'))
      assert.ok(command.includes('HKLM:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\DoubaoWork'))
      assert.ok(command.includes('HKLM:\\Software\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\DoubaoWork'))
      return callback(null, `DoubaoWork|"${executable}"\r\n`)
    }
    return callback(Object.assign(new Error('unexpected PowerShell command'), { code: 'ENOENT' }), '')
  })
  const found = await discoverClientExe('win32', {})
  assert.equal(found, executable, `${registryScript}\npaths=${JSON.stringify(native.existsSync.mock.calls)} expected=${JSON.stringify(executable)}`)
})

test.each([
  { drive: 'D', directory: 'Program Files', client: 'DoubaoWork' },
  { drive: 'Z', directory: 'Program Files (x86)', client: 'Doubao' },
])('Windows probes $drive:\\$directory for $client without uninstall records', async ({ drive, directory, client }) => {
  const root = `${drive}:\\${directory}\\${client}`
  const exe = `${root}\\app\\${client}.exe`
  native.existsSync.mockImplementation(path => path === exe || path === `${root}\\${client}.exe`)
  native.execFile.mockImplementation((_file, args, _options, callback) => {
    const command = args.at(-1)
    if (!command.includes('Get-ItemProperty')) return callback(null, '')
    assert.match(command, /DriveInfo\]::GetDrives\(\)/)
    assert.match(command, /DriveType -eq 'Fixed' -and .*\.IsReady/)
    return callback(null, `Drive|\\\\server\\share\r\nDrive|Q:\\folder\r\nDrive|C:\\\r\nDrive|${drive}:\\\r\n`)
  })
  assert.equal(await discoverClientExe('win32', { ProgramFiles: 'C:\\Program Files' }), exe)
  assert.equal(native.execFile.mock.calls.length, 2)
  for (const [path] of native.existsSync.mock.calls) assert.match(path, /^[CDZ]:\\/)
})

const workInstall = 'E:\\Custom Folder\\DoubaoWork'
test.each([
  `"${workInstall}\\DoubaoWork.exe",0`,
  `${workInstall}\\DoubaoWork.exe,0`,
  `${workInstall}\\icon.ico`,
  `${workInstall}\\icons.dll,-1`,
  `${workInstall}\\uninstall.exe /S`,
])('Windows resolves registry value %s before checking other drives and prefers the app executable', async entry => {
  const exe = `${workInstall}\\app\\DoubaoWork.exe`
  native.execFile.mockImplementation((_file, args, _options, callback) =>
    callback(null, args.at(-1).includes('Get-ItemProperty') ? `Drive|D:\\\r\nDoubaoWork|${entry}\r\n` : ''))
  assert.equal(await discoverClientExe('win32', {}), exe)
})

test('Windows retains a valid running path if one process name was missing', async () => {
  const exe = 'D:\\Custom\\app\\DoubaoWork.exe'
  native.execFile.mockImplementation((_file, _args, _options, callback) =>
    callback(Object.assign(new Error('missing process'), { code: 1 }), exe))
  assert.equal(await discoverClientExe('win32', {}), exe)
  assert.equal(native.execFile.mock.calls.length, 1)
})

test('Windows discards partial registry output when discovery is cancelled', async () => {
  const controller = new AbortController()
  native.execFile.mockImplementation((_file, args, _options, callback) => {
    if (!args.at(-1).includes('Get-ItemProperty')) return callback(null, '')
    controller.abort()
    return callback(Object.assign(new Error('cancelled'), { code: 1 }), 'DoubaoWork|"D:\\Custom\\icon.ico"')
  })
  await assert.rejects(discoverClientExe('win32', {}, controller.signal), { name: 'AbortError' })
  expect(native.existsSync).not.toHaveBeenCalled()
})

test.each([
  { code: 'ENOENT' },
  { code: 1, killed: true },
  { code: 1, signal: 'SIGTERM' },
])('failed Windows probes ignore incomplete output on $code $killed $signal', async fields => {
  const exe = 'E:\\Custom\\app\\DoubaoWork.exe'
  native.existsSync.mockImplementation(path => path === exe)
  native.execFile.mockImplementation((_file, args, _options, callback) =>
    callback(Object.assign(new Error('incomplete discovery'), fields), args.at(-1).includes('Get-ItemProperty') ? `DoubaoWork|"${exe}"` : exe))
  assert.equal(await discoverClientExe('win32', {}), undefined)
})

// Run the production discovery scripts in Windows PowerShell 5.1. Only the
// process/registry data is replaced; stdout encoding and Node decoding are real.
test.skipIf(process.platform !== 'win32').each(['running', 'display-icon', 'uninstall', 'partial registry'] as const)(
  'Windows PowerShell preserves a Chinese custom path from %s under code page 936', async source => {
    const { execFile: realExecFile } = await vi.importActual<typeof import('node:child_process')>('node:child_process')
    const root = 'D:\\应用程序\\豆包 客户端'
    const executable = `${root}\\app\\Doubao.exe`
    const legacyEncoding = '[Console]::OutputEncoding = [System.Text.Encoding]::GetEncoding(936); '
    const baseline = await new Promise<Buffer>((resolve, reject) => {
      realExecFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `${legacyEncoding}Write-Output '${executable}'`],
        { encoding: 'buffer', timeout: 6000, windowsHide: true }, (error, stdout) => error ? reject(error) : resolve(stdout))
    })
    assert.equal(new TextDecoder('gbk').decode(baseline).trim(), executable, 'fixture must really produce legacy encoded bytes')
    assert.notEqual(baseline.toString('utf8').trim(), executable, 'Node default decoding must reproduce the original failure')
    const processData = source === 'running' ? `[PSCustomObject]@{Path='${executable}'}` : ''
    const registryData = source === 'display-icon' || source === 'partial registry'
      ? `[PSCustomObject]@{DisplayIcon='"${root}\\icon.ico",0'}`
      : `[PSCustomObject]@{UninstallString='"${root}\\uninstall.exe" /S'}`
    const fixture = `${legacyEncoding}
      function Get-Process { [CmdletBinding()] param([string[]]$Name) ${processData} }
      function Get-ItemProperty { [CmdletBinding()] param([string]$LiteralPath) ${registryData} }
    `
    native.existsSync.mockImplementation((value: string) => value === executable)
    native.execFile.mockImplementation((file: string, args: string[], options, callback) => {
      assert.equal(file, 'powershell.exe')
      const script = args.at(-1) ?? ''
      const exit = source === 'partial registry' && script.includes('Get-ItemProperty') ? '\nexit 1' : ''
      return realExecFile(file, [...args.slice(0, -1), fixture + script + exit], options, callback)
    })
    assert.equal(await discoverClientExe('win32', {}), executable)
  }, 20_000,
)

test('a running client without debugging asks with two explicit choices and manual exit never quits', async () => {
  running = true
  await assert.rejects(launchClient(9444, 'darwin', env), error => error instanceof BridgeStartupError && error.code === 'BRIDGE_RESTART_REQUIRED' && error.message.includes('手动退出'))
  const dialog = commands().find(command => command.includes('display dialog'))!
  assert.ok(dialog.includes(restart)); assert.ok(dialog.includes(manual)); assert.ok(dialog.includes(`default button "${manual}"`))
  assert.ok(dialog.includes('activate\nreturn button returned of (display dialog'))
  assert.equal(quits, 0)
  expect(native.spawn).not.toHaveBeenCalled()
})

test('a running client is still prompted when executable discovery would fail', async () => {
  running = true
  native.existsSync.mockReturnValue(false)
  await assert.rejects(launchClient(9444, 'darwin', {}), { code: 'BRIDGE_RESTART_REQUIRED' })
  assert.ok(commands().some(command => command.includes('display dialog')))
  assert.equal(quits, 0)
})

test('explicit restart choice gracefully quits and verifies exit before launching', async () => {
  running = true; promptResult = restart
  assert.equal(await launchClient(9444, 'darwin', env), true)
  assert.equal(quits, 1)
  expect(native.spawn).toHaveBeenCalledTimes(1)
  assert.ok(commands().some(command => command.includes('tell application "Doubao" to quit')))
  assert.equal(commands().some(command => /SIGKILL|pkill -9|taskkill.*\/F/.test(command)), false)
})

test('failed graceful exit stops instead of forcing the client down or launching twice', async () => {
  running = true; promptResult = restart; quitWorks = false
  await assert.rejects(launchClient(9444, 'darwin', env), { code: 'BRIDGE_QUIT_FAILED' })
  assert.equal(quits, 1)
  expect(native.spawn).not.toHaveBeenCalled()
  assert.equal(commands().some(command => /SIGKILL|pkill -9|taskkill.*\/F/.test(command)), false)
})

test('auto restart requires explicit opt-in; explicit false overrides the environment', async () => {
  running = true
  assert.equal(await launchClient(9444, 'darwin', env, { autoRestartRunning: true }), true)
  assert.equal(commands().some(command => command.includes('display dialog')), false)
  assert.equal(quits, 1)
  running = true; portOpen = false; native.spawn.mockClear()
  await assert.rejects(launchClient(9444, 'darwin', { ...env, DOUBAO_DOCK_BRIDGE_RESTART: '1' }, { autoRestartRunning: false }), { code: 'BRIDGE_RESTART_REQUIRED' })
  assert.equal(quits, 1)
  expect(native.spawn).not.toHaveBeenCalled()
})

test.each(['darwin', 'win32'] as const)('background checks on %s do not show a dialog or stop a running client', async platform => {
  running = true
  assert.equal(await launchClient(9444, platform, env, { interactive: false }), false)
  assert.equal(commands().some(command => /display dialog|ShowDialog/.test(command)), false)
  for (const [, , options] of native.execFile.mock.calls) assert.equal(options.windowsHide, true)
  assert.equal(quits, 0)
  expect(native.spawn).not.toHaveBeenCalled()
})

test('a port opened while the dialog is displayed is reused without a restart', async () => {
  running = true; promptResult = restart; onPrompt = () => { portOpen = true }
  assert.equal(await launchClient(9444, 'darwin', env), true)
  assert.equal(quits, 0)
  expect(native.spawn).not.toHaveBeenCalled()
})

test('cancellation during a dialog prevents subsequent process changes', async () => {
  running = true; promptResult = restart
  const controller = new AbortController()
  onPrompt = () => controller.abort()
  await assert.rejects(launchClient(9444, 'darwin', env, { signal: controller.signal }), { name: 'AbortError' })
  assert.equal(quits, 0)
  expect(native.spawn).not.toHaveBeenCalled()
})

test('missing dialog tools return an actionable prompt without any process changes', async () => {
  running = true
  await assert.rejects(launchClient(9444, 'linux', env), error => error instanceof BridgeStartupError
    && error.code === 'BRIDGE_RESTART_REQUIRED' && error.message.includes('调试端口') && error.message.includes('手动退出豆包'))
  assert.ok(commands().some(command => command.startsWith('zenity ')))
  assert.ok(commands().some(command => command.startsWith('kdialog ')))
  assert.equal(quits, 0)
  expect(native.spawn).not.toHaveBeenCalled()
})

test('Windows restart asks all client processes to close gracefully', async () => {
  running = true
  assert.equal(await launchClient(9444, 'win32', env, { autoRestartRunning: true }), true)
  assert.equal(quits, 1)
  assert.ok(commands().some(command => command.includes('CloseMainWindow')))
  assert.equal(commands().some(command => command.includes('taskkill')), false)
})

test.each(['DoubaoWork', 'Doubao'])('an authorized %s restart cleans up headless remnants after the grace period (#36)', async name => {
  running = true; runningName = name; quitWorks = false
  assert.equal(await launchClient(9444, 'win32', env, { autoRestartRunning: true }), true)
  assert.equal(quits, 1)
  assert.equal(forceQuits, 1)
  const graceful = native.execFile.mock.calls.find(([file, args]) => file === 'powershell.exe' && (args.at(-1) as string).includes('CloseMainWindow'))
  const forced = native.execFile.mock.calls.find(([file, args]) => file === 'powershell.exe' && (args.at(-1) as string).includes('Stop-Process -Force'))
  assert.ok(graceful)
  assert.ok(forced)
  assert.match(forced![1].at(-1) as string, /-Name DoubaoWork,Doubao\b/)
})

test.each(['DoubaoWork', 'Doubao'].flatMap(name => [
  { label: 'a main window', handles: [12345] },
  { label: 'a main window alongside headless renderer processes', handles: [0, 12345, 0] },
  { label: 'a failed window query', handles: new Error('window query failed') },
  { label: 'an unknown window handle', handles: [0, null] },
  { label: 'a malformed query result', handles: {} },
  { label: 'no confirmed remaining processes', handles: [] },
].map(fixture => ({ ...fixture, name }))))('an authorized $name restart preserves the process group with $label', async ({ handles, name }) => {
  running = true; runningName = name; quitWorks = false; clientWindowHandles = handles
  await assert.rejects(launchClient(9444, 'win32', env, { autoRestartRunning: true }), { code: 'BRIDGE_QUIT_FAILED' })
  assert.equal(quits, 1)
  assert.equal(forceQuits, 0)
  assert.equal(running, true)
  expect(native.spawn).not.toHaveBeenCalled()
})

test('a failed Windows window query with partial stdout never authorizes cleanup', async () => {
  running = true; runningName = 'DoubaoWork'; quitWorks = false
  const original = native.execFile.getMockImplementation()!
  native.execFile.mockImplementation((file, args, options, callback) => {
    if (args.at(-1)?.includes('ConvertTo-Json')) return callback(Object.assign(new Error('window query failed'), { code: 1 }), '[0]')
    return original(file, args, options, callback)
  })
  await assert.rejects(launchClient(9444, 'win32', env, { autoRestartRunning: true }), { code: 'BRIDGE_QUIT_FAILED' })
  assert.equal(forceQuits, 0)
  expect(native.spawn).not.toHaveBeenCalled()
})

test.each(['DoubaoWork', 'Doubao'])('a %s window appearing before cleanup preserves its whole process group', async name => {
  running = true; runningName = name; quitWorks = false
  clientWindowHandlesAtForce = [0, 12345, 0]
  await assert.rejects(launchClient(9444, 'win32', env, { autoRestartRunning: true }), { code: 'BRIDGE_QUIT_FAILED' })
  assert.equal(forceQuits, 0)
  assert.equal(running, true)
  expect(native.spawn).not.toHaveBeenCalled()
})

// Execute the production window checks in PowerShell, replacing process data
// and termination only. The fixture honors process names so a window belonging
// to either product protects the combined group. No real client is touched.
const processFixture = (name: string, handles: number[]) => handles.map(handle => ({ name, handle }))
test.skipIf(process.platform !== 'win32').each([
  ...['DoubaoWork', 'Doubao'].flatMap(name => [
    { label: `${name} headless remnants`, initial: processFixture(name, [0, 0]), final: processFixture(name, [0, 0]), restarted: true },
    { label: `${name} window with renderer children`, initial: processFixture(name, [0, 12345, 0]), final: processFixture(name, [0, 12345, 0]), restarted: false },
  ]),
  { label: 'one legacy headless remnant', initial: processFixture('Doubao', [0]), final: processFixture('Doubao', [0]), restarted: true },
  { label: 'both products headless', initial: [...processFixture('DoubaoWork', [0]), ...processFixture('Doubao', [0])], final: [...processFixture('DoubaoWork', [0]), ...processFixture('Doubao', [0])], restarted: true },
  { label: 'a legacy window protecting Work remnants', initial: [...processFixture('DoubaoWork', [0]), ...processFixture('Doubao', [12345])], final: [...processFixture('DoubaoWork', [0]), ...processFixture('Doubao', [12345])], restarted: false },
  { label: 'a Work window protecting legacy remnants', initial: [...processFixture('DoubaoWork', [12345]), ...processFixture('Doubao', [0])], final: [...processFixture('DoubaoWork', [12345]), ...processFixture('Doubao', [0])], restarted: false },
  { label: 'a legacy window appearing before cleanup', initial: processFixture('DoubaoWork', [0]), final: [...processFixture('DoubaoWork', [0]), ...processFixture('Doubao', [12345])], restarted: false },
  { label: 'a failed refresh before cleanup', initial: processFixture('Doubao', [0]), final: null, restarted: false },
])('Windows PowerShell handles $label', async ({ initial, final, restarted }) => {
  const { execFile: realExecFile } = await vi.importActual<typeof import('node:child_process')>('node:child_process')
  const original = native.execFile.getMockImplementation()!
  running = true; quitWorks = false
  native.execFile.mockImplementation((file, args, options, callback) => {
    const command: string = args.at(-1) ?? ''
    if (file !== 'powershell.exe' || (!command.includes('ConvertTo-Json') && !command.includes('Stop-Process -Force'))) return original(file, args, options, callback)
    const processes = command.includes('ConvertTo-Json') ? initial : final
    const processData = (processes ?? processFixture('Doubao', [0])).map(({ name, handle }) => `if ($Name -contains '${name}') { $p = [PSCustomObject]@{ProcessName='${name}';MainWindowHandle=[IntPtr]${handle}}; Add-Member -InputObject $p -MemberType ScriptMethod -Name Refresh -Value {${processes === null ? "throw 'refresh failed'" : ''}}; $p }`).join('; ')
    const fixture = `function Get-Process { [CmdletBinding()] param([string[]]$Name) ${processData} }; function Stop-Process { [CmdletBinding()] param([Parameter(ValueFromPipeline=$true)]$InputObject,[switch]$Force) process {} }; `
    return realExecFile(file, [...args.slice(0, -1), fixture + command], options, (error, stdout, stderr) => {
      if (command.includes('Stop-Process -Force') && String(stdout).trim() === 'stopped') { forceQuits++; running = false }
      callback(error, stdout, stderr)
    })
  })
  const launch = launchClient(9444, 'win32', env, { autoRestartRunning: true })
  if (restarted) assert.equal(await launch, true)
  else await assert.rejects(launch, { code: 'BRIDGE_QUIT_FAILED' })
  assert.equal(forceQuits, restarted ? 1 : 0)
  assert.equal(native.spawn.mock.calls.length, restarted ? 1 : 0)
}, 20_000)

test.each(['DoubaoWork', 'Doubao'])('choosing manual exit leaves %s headless remnants untouched', async name => {
  running = true; runningName = name; quitWorks = false
  await assert.rejects(launchClient(9444, 'win32', env), { code: 'BRIDGE_RESTART_REQUIRED' })
  assert.equal(quits, 0)
  assert.equal(forceQuits, 0)
  assert.equal(running, true)
  expect(native.spawn).not.toHaveBeenCalled()
})

test.each(['darwin', 'win32'] as const)('an exit during the last graceful wait on %s is observed before reporting failure', async platform => {
  running = true; quitWorks = false
  let waits = 0
  native.delay.mockImplementation(async () => { if (++waits === 25) running = false })
  assert.equal(await launchClient(9444, platform, env, { autoRestartRunning: true }), true)
  assert.equal(forceQuits, 0)
  expect(native.spawn).toHaveBeenCalledTimes(1)
})

test.each(['window query', 'cleanup recheck'])('a client exiting during the final %s launches without a false quit failure', async stage => {
  running = true; quitWorks = false
  const original = native.execFile.getMockImplementation()!
  native.execFile.mockImplementation((file, args, options, callback) => {
    const command: string = args.at(-1) ?? ''
    if (file === 'powershell.exe' && command.includes(stage === 'window query' ? 'ConvertTo-Json' : 'Stop-Process -Force')) {
      running = false
      return callback(null, stage === 'window query' ? '[]' : '')
    }
    return original(file, args, options, callback)
  })
  assert.equal(await launchClient(9444, 'win32', env, { autoRestartRunning: true }), true)
  assert.equal(forceQuits, 0)
  expect(native.spawn).toHaveBeenCalledTimes(1)
})

test('a failed cleanup with partial stdout stops instead of launching another client', async () => {
  running = true; quitWorks = false
  const original = native.execFile.getMockImplementation()!
  native.execFile.mockImplementation((file, args, options, callback) => {
    if (file === 'powershell.exe' && args.at(-1)?.includes('Stop-Process -Force')) return callback(Object.assign(new Error('access denied'), { code: 1 }), 'stopped')
    return original(file, args, options, callback)
  })
  await assert.rejects(launchClient(9444, 'win32', env, { autoRestartRunning: true }), { code: 'BRIDGE_QUIT_FAILED' })
  assert.equal(forceQuits, 0)
  assert.equal(running, true)
  expect(native.spawn).not.toHaveBeenCalled()
})

test('cancellation after the window query prevents cleanup and relaunch', async () => {
  running = true; quitWorks = false
  const controller = new AbortController()
  const original = native.execFile.getMockImplementation()!
  native.execFile.mockImplementation((file, args, options, callback) => {
    if (file === 'powershell.exe' && args.at(-1)?.includes('ConvertTo-Json')) {
      controller.abort()
      return callback(null, '[0]')
    }
    return original(file, args, options, callback)
  })
  await assert.rejects(launchClient(9444, 'win32', env, { autoRestartRunning: true, signal: controller.signal }), { name: 'AbortError' })
  assert.equal(forceQuits, 0)
  assert.equal(running, true)
  expect(native.spawn).not.toHaveBeenCalled()
})

test('Windows native dialog offers the same two choices and defaults to manual exit', async () => {
  running = true
  await assert.rejects(launchClient(9444, 'win32', env), { code: 'BRIDGE_RESTART_REQUIRED' })
  const [, args, options] = native.execFile.mock.calls.find(([file, args]) => file === 'powershell.exe' && args.at(-1)?.includes('ShowDialog'))!
  const dialog = args.at(-1) as string
  assert.ok(args.includes('-STA'), 'Windows Forms must run in a single-threaded apartment')
  assert.equal(options.windowsHide, false, 'SW_HIDE must not suppress the confirmation window')
  assert.ok(dialog.includes(restart)); assert.ok(dialog.includes(manual))
  assert.ok(dialog.includes('$form.AcceptButton = $manual'))
  assert.ok(dialog.includes('$form.CancelButton = $manual'))
  assert.ok(dialog.includes('$form.Add_Shown({$form.Activate()})'))
  assert.equal(running, true)
  assert.equal(quits, 0)
  expect(native.spawn).not.toHaveBeenCalled()
})

test('accepting the visible Windows confirmation quits before launching and keeps process probes hidden', async () => {
  running = true; promptResult = restart
  assert.equal(await launchClient(9444, 'win32', env), true)
  assert.equal(quits, 1)
  expect(native.spawn).toHaveBeenCalledTimes(1)
  const quitIndex = native.execFile.mock.calls.findIndex(([file, args]) => file === 'powershell.exe' && args.at(-1)?.includes('CloseMainWindow'))
  assert.ok(quitIndex >= 0)
  assert.ok(native.execFile.mock.invocationCallOrder[quitIndex] < native.spawn.mock.invocationCallOrder[0])
  for (const [file, args, options] of native.execFile.mock.calls) {
    const dialog = file === 'powershell.exe' && args.at(-1)?.includes('ShowDialog')
    assert.equal(options.windowsHide, !dialog, 'only the interactive confirmation may create a visible process window')
  }
})

test.skipIf(process.platform !== 'win32')('the real Windows confirmation is visible before accepting a restart', async () => {
  const { execFile: realExecFile } = await vi.importActual<typeof import('node:child_process')>('node:child_process')
  const original = native.execFile.getMockImplementation()!
  let confirmationProcess: import('node:child_process').ChildProcess | undefined
  let visibility = ''
  running = true
  native.execFile.mockImplementation((file: string, args: string[], options, callback) => {
    const script = args.at(-1) ?? ''
    if (file !== 'powershell.exe' || !script.includes('$form.ShowDialog()')) return original(file, args, options, callback)
    // Keep the production form and startup options. The timer checks its native
    // visibility and clicks only this process's restart or manual-exit button.
    const fixture = `
      Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; public static class DockDialogVisibilityFixture { [DllImport("user32.dll")] [return: MarshalAs(UnmanagedType.Bool)] public static extern bool IsWindowVisible(IntPtr window); }';
      $visibilityTimer = New-Object System.Windows.Forms.Timer;
      $visibilityTimer.Interval = 250;
      $visibilityTimer.Add_Tick({
        $visibilityTimer.Stop();
        try {
          if ($form.Visible -and [DockDialogVisibilityFixture]::IsWindowVisible($form.Handle)) {
            [Console]::Error.WriteLine('DOCK_DIALOG_VISIBLE');
            $restart.PerformClick();
          } else {
            [Console]::Error.WriteLine('DOCK_DIALOG_HIDDEN');
            $manual.PerformClick();
          }
        } finally { $form.Close(); $visibilityTimer.Dispose(); }
      });
      $visibilityTimer.Start();
    `
    const instrumented = script.replace('if ($form.ShowDialog()', `${fixture} if ($form.ShowDialog()`)
    assert.notEqual(instrumented, script, 'the fixture must run before the production modal loop')
    confirmationProcess = realExecFile(file, [...args.slice(0, -1), instrumented], options, (error, stdout, stderr) => {
      visibility = String(stderr).trim()
      callback(error, stdout, stderr)
    })
    return confirmationProcess
  })
  try {
    assert.equal(await launchClient(9444, 'win32', env, { confirmTimeoutMs: 10_000 }), true)
    assert.equal(visibility, 'DOCK_DIALOG_VISIBLE', 'the native window must be visible before the fixture accepts')
    assert.equal(quits, 1)
    expect(native.spawn).toHaveBeenCalledTimes(1)
  } finally {
    // The child timeout also bounds a dialog whose modal loop never starts.
    if (confirmationProcess?.exitCode === null && confirmationProcess.signalCode === null) confirmationProcess.kill()
  }
}, 15_000)

test('a failed Windows confirmation leaves the client running without executable discovery', async () => {
  running = true
  const original = native.execFile.getMockImplementation()!
  native.execFile.mockImplementation((file, args, options, callback) => {
    if (file === 'powershell.exe' && args.at(-1)?.includes('ShowDialog')) {
      assert.equal(options.windowsHide, false)
      return callback(Object.assign(new Error('dialog unavailable'), { code: 'EACCES' }))
    }
    return original(file, args, options, callback)
  })
  await assert.rejects(launchClient(9444, 'win32', env), { code: 'BRIDGE_RESTART_REQUIRED' })
  assert.equal(running, true)
  assert.equal(quits, 0)
  expect(native.spawn).not.toHaveBeenCalled()
  expect(native.existsSync).not.toHaveBeenCalled()
})

test('failed process discovery does not assume the app is stopped or spawn another instance', async () => {
  native.execFile.mockImplementation((_file, _args, _options, callback) => callback(Object.assign(new Error('access denied'), { code: 'EACCES' })))
  await assert.rejects(launchClient(9444, 'darwin', env), error => error instanceof BridgeStartupError && error.message.includes('无法确认'))
  assert.equal(quits, 0)
  expect(native.spawn).not.toHaveBeenCalled()
})


test('a cached missing-client launch cannot hide a client opened before the next session', async () => {
  native.existsSync.mockReturnValue(false)
  assert.equal(await ensureBridge(9555), false)
  running = true
  await assert.rejects(ensureBridge(9555), { code: 'BRIDGE_RESTART_REQUIRED' })
  assert.equal(quits, 0)
  expect(native.spawn).not.toHaveBeenCalled()
})

test('concurrent sessions discovering a newly opened client still share one startup attempt', async () => {
  assert.equal(await ensureBridge(9556, { launch: async () => false }), false)
  running = true
  const probes: Array<() => void> = []
  const processProbe = process.platform === 'win32' ? 'tasklist' : 'pgrep'
  const original = native.execFile.getMockImplementation()!
  native.execFile.mockImplementation((file, args, options, callback) => {
    if (file === processProbe && probes.length < 2) probes.push(() => original(file, args, options, callback))
    else original(file, args, options, callback)
  })
  let finish!: (ready: boolean) => void
  const launch = vi.fn(() => new Promise<boolean>(resolve => { finish = resolve }))
  const first = ensureBridge(9556, { launch }), second = ensureBridge(9556, { launch })
  await vi.waitUntil(() => probes.length === 2)
  for (const probe of probes) probe()
  await vi.waitUntil(() => launch.mock.calls.length > 0)
  try {
    assert.equal(launch.mock.calls.length, 1)
    finish(true)
    assert.deepEqual(await Promise.all([first, second]), [true, true])
    assert.equal(launch.mock.calls.length, 1)
  } finally { finish?.(true) }
})
