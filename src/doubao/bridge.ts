/**
 * Signed-request bridge through the official Doubao desktop client.
 *
 * The official client's own fetch hook supplies its runtime request signature;
 * this plugin does not implement that algorithm. A signed page request can
 * resolve a direct-request refusal, but does not guarantee upstream acceptance.
 *
 * This module drives the client over the DevTools protocol and lets the page
 * perform the fetch itself, so its own hook adds the signature. Each body chunk
 * is pushed back through a Runtime binding as soon as it arrives, which keeps
 * streaming intact. The caller supplies the expected account; guarded requests
 * verify it in the same page execution context before dispatching business work.
 */
import { execFile, spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { setTimeout as delay } from 'node:timers/promises'
import { posix, win32 } from 'node:path'
import { PATHS, record } from './protocol.js'
import { readBoundedResponse } from '../response.js'
import { accountMenuProgram, type DesktopAccountSelection, type DesktopAccountTarget } from './account-menu.js'

export const DEFAULT_BRIDGE_PORT = 9222
/**
 * A human confirmation must not consume the whole generation deadline. The
 * default leaves enough time to notice, read and answer a native dialog while
 * keeping interactive bridge preparation bounded; hosts may override it.
 */
export const DEFAULT_BRIDGE_CONFIRM_TIMEOUT_MS = 120_000
const PUSH_BINDING = '__dshDoubaoDockPush'
const SESSION_VAR = '__dshDoubaoDockSession'
const CREDENTIAL_MARKER_HEADER = 'x-dsh-doubao-credential-lease'
export const BRIDGE_STREAM_BUFFER_MAX_BYTES = 8_388_608
export const BRIDGE_STREAM_HIGH_WATER_BYTES = 262_144
const BRIDGE_STREAM_MAX_PENDING_CHUNKS = 64
const BRIDGE_STREAM_CHUNK_CHARACTERS = 16_384
const BRIDGE_STREAM_TIMEOUT_MS = 300_000
const BRIDGE_JSON_TIMEOUT_MS = 30_000

export class BridgeTimeoutError extends Error {
  readonly code = 'BRIDGE_TIMEOUT'
  constructor() { super('豆包签名桥请求超时。'); this.name = 'BridgeTimeoutError' }
}

export class BridgeBufferOverflowError extends Error {
  readonly code = 'BRIDGE_BUFFER_OVERFLOW'
  constructor() { super('豆包签名桥响应积压超过 8 MiB，已停止本轮请求。'); this.name = 'BridgeBufferOverflowError' }
}

export interface BridgeJsonResult { status: number; text: string }
export interface BridgeResponseMetadata { status: number; contentType: string }
/** Fixed page-request header profiles; session headers are never forwarded. */
export type BridgeJsonProtocol = 'json' | 'im'
export type BridgeIdentityErrorCode = 'BRIDGE_ACCOUNT_MISMATCH' | 'BRIDGE_IDENTITY_UNCONFIRMED'
export const BRIDGE_ACCOUNT_MISMATCH_MESSAGE = '官方客户端与插件所选账号不一致。请在账号页点击「同步到豆包」，或在豆包里手动切换后重试。本轮未发送业务请求或直连请求。'

/** Fixed diagnostics only: page identities and response bodies never cross this boundary. */
export class BridgeIdentityError extends Error {
  constructor(readonly code: BridgeIdentityErrorCode) {
    super(code === 'BRIDGE_ACCOUNT_MISMATCH'
      ? BRIDGE_ACCOUNT_MISMATCH_MESSAGE
      : '无法核验实际代发页面的登录账号，本轮未发送业务请求。')
    this.name = 'BridgeIdentityError'
  }
}

function identityErrorCode(value: unknown): BridgeIdentityErrorCode | undefined {
  return value === 'BRIDGE_ACCOUNT_MISMATCH' || value === 'BRIDGE_IDENTITY_UNCONFIRMED' ? value : undefined
}

export interface BridgeTransport {
  available(port: number, signal?: AbortSignal): Promise<boolean>
  ensure(port: number, options?: BridgeEnsureOptions): Promise<boolean>
  /** Only for a foreground activation. A click does not establish the signer's identity. */
  switchAccount?(target: DesktopAccountTarget, port: number, signal: AbortSignal): Promise<DesktopAccountSelection>
  /** Runs synchronously after page credentials are verified and immediately before the business fetch is released. */
  stream(url: string, body: string, port: number, signal?: AbortSignal, onResponse?: (response: BridgeResponseMetadata) => void, expectedUserId?: string, onDispatch?: () => void): AsyncIterable<string>
  json(url: string, body: string | undefined, port: number, signal?: AbortSignal, protocol?: BridgeJsonProtocol, expectedUserId?: string): Promise<BridgeJsonResult>
}

interface Target { type?: unknown; url?: unknown; webSocketDebuggerUrl?: unknown }

/** The client opens background targets too; only the chat surface has a cookie jar. */
export function pickTarget(list: unknown): Target | undefined {
  if (!Array.isArray(list)) return undefined
  return list.find(item => {
    const target = record(item) as Target | undefined
    if (target?.type !== 'page' || typeof target.url !== 'string') return false
    try {
      const url = new URL(target.url)
      if (url.username || url.password) return false
      return url.origin === 'https://www.doubao.com'
        || ((url.protocol === 'doubao:' || url.protocol === 'chrome:') && url.hostname === 'doubao-chat' && !url.port)
        || (url.protocol === 'doubaowork:' && url.hostname === 'doubaowork-chat' && !url.port)
        || (url.protocol === 'chrome:' && url.hostname === 'doubaowork-chat' && !url.port)
    } catch { return false }
  }) as Target | undefined
}

async function listTargets(port: number, signal?: AbortSignal): Promise<unknown> {
  const deadline = probeSignal(signal)
  const response = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: deadline })
  if (!response.ok) { void response.body?.cancel().catch(() => {}); return undefined }
  return JSON.parse(await readBoundedResponse(response, 1_048_576, deadline))
}

export async function bridgeAvailable(port = DEFAULT_BRIDGE_PORT, signal?: AbortSignal): Promise<boolean> {
  signal?.throwIfAborted()
  const targets = await listTargets(port, signal).catch(() => undefined)
  signal?.throwIfAborted()
  return Boolean(pickTarget(targets))
}

/* ------------------------------------------------------------------ *
 * Bridge diagnosis
 * ------------------------------------------------------------------ */

/**
 * Why "the bridge is unavailable" is not one condition.
 *
 * `bridgeAvailable` answers a single boolean, so every distinct cause reached
 * the user as the same sentence — "打开启用调试端口的官方客户端后重试" — whether
 * the client was not running at all, was running without a debug port, or had
 * its port taken by some other program. None of those has the same fix, and the
 * user cannot tell which one they are in: issue #13 turned into a round of
 * "please send the error details" precisely because the plugin never had them.
 *
 * Everything here is PASSIVE on purpose. A background check (quota, check-in,
 * account verification) must never start, quit or restart the official client;
 * it may only look. The probes are therefore reads: one HTTP call to
 * `/json/version`, one to `/json/list`, a process query, and — only when the
 * client is not running, which is when a launch would be attempted — discovery.
 */
export type BridgeStateCode = 'ready' | 'client-not-running' | 'debug-port-off' | 'port-foreign' | 'probe-failed'

export interface BridgeDiagnosis {
  port: number
  /** `/json/version` answered: something Chromium-like holds the port. */
  portOpen: boolean
  /** A `doubao-chat` page is there, so signing is possible. */
  targetFound: boolean
  /** `undefined` when the process probe itself could not answer. */
  clientRunning: boolean | undefined
  /** `undefined` when it was not probed (client running) or could not answer. */
  clientFound: boolean | undefined
  code: BridgeStateCode
}

/** Total wall clock a failure path may spend explaining itself. */
const BRIDGE_DIAGNOSIS_BUDGET_MS = 3000
/** Discovery is the expensive probe; never let it eat the whole budget. */
const BRIDGE_DISCOVERY_BUDGET_MS = 1200

let lastDiagnosis: { at: number; state: BridgeDiagnosis } | undefined

/** The most recent diagnosis, for the settings panel's 诊断 tab. */
export function lastBridgeDiagnosis(): { at: number; state: BridgeDiagnosis } | undefined {
  return lastDiagnosis
}

export function recordBridgeDiagnosis(state: BridgeDiagnosis): void {
  lastDiagnosis = { at: Date.now(), state }
}

/** One sentence a user can act on, per cause. */
export function describeBridgeState(state: BridgeDiagnosis): string {
  const port = `127.0.0.1:${state.port}`
  switch (state.code) {
    case 'ready':
      return '签名桥连接正常。'
    case 'client-not-running':
      return state.clientFound === false
        ? `官方客户端没有运行，且没有找到可启动的豆包程序。请先手动打开豆包，或在设置里指定客户端路径（DOUBAO_DOCK_CLIENT_PATH）。`
        : `官方客户端没有运行。额度、签到和账号核验不会自动启动豆包；在豆包卡片里发起一次对话，或在确认后重启客户端即可。`
    case 'debug-port-off':
      return `豆包正在运行，但没有在 ${port} 上开启调试端口。调试端口只能在启动时开启；在卡片里发起一次对话时会询问是否退出并重启豆包（可在设置里允许自动重启）。`
    case 'port-foreign':
      return `${port} 已被其他程序占用，或豆包页面尚未加载完成。请关闭占用该端口的程序；若端口确实属于豆包，请重新打开豆包的工作页面后重试。`
    default:
      return `无法确认签名桥状态：端口或进程探测没有及时返回。系统繁忙时可稍后重新发起对话，插件会再次检查并按需启动豆包；也请确认本机允许访问 ${port}，并在诊断页查看最近一次结果。`
  }
}

/**
 * Explain the bridge's state without changing it.
 *
 * Never rejects: a probe that fails is itself a diagnosis (`probe-failed`),
 * because the caller is already on an error path and a second exception there
 * would replace the real failure with a diagnostic one.
 */
export async function diagnoseBridge(
  port = DEFAULT_BRIDGE_PORT,
  platform = process.platform,
  env = process.env,
  options: { signal?: AbortSignal; budgetMs?: number } = {},
): Promise<BridgeDiagnosis> {
  const budget = options.budgetMs ?? BRIDGE_DIAGNOSIS_BUDGET_MS
  const overall = AbortSignal.timeout(budget)
  const signal = options.signal ? AbortSignal.any([options.signal, overall]) : overall
  const base: BridgeDiagnosis = { port, portOpen: false, targetFound: false, clientRunning: undefined, clientFound: undefined, code: 'probe-failed' }
  try {
    base.targetFound = await bridgeAvailable(port, signal).catch(() => false)
    if (base.targetFound) return remember({ ...base, code: 'ready' }, options.signal)
    base.portOpen = await debugPortAvailable(port, signal).catch(() => false)
    // `clientRunning` RESOLVES with the answer and only rejects when the probe
    // itself could not run, so the two outcomes must stay separate: a rejection
    // is "unknown", not "not running".
    base.clientRunning = await clientRunning(platform, signal).then((running) => running).catch(() => undefined)
    // A port that answers without a Doubao page is not the client's: the client
    // always exposes one, so this is another program holding the number.
    if (base.portOpen) return remember({ ...base, code: 'port-foreign' }, options.signal)
    if (base.clientRunning === undefined) return remember({ ...base, code: 'probe-failed' }, options.signal)
    if (base.clientRunning) return remember({ ...base, code: 'debug-port-off' }, options.signal)
    // Only now is a launch a real possibility, so only now is discovery worth
    // its cost: its answer is exactly "could a chat turn start the client?".
    base.clientFound = await discoverClientExe(platform, env, AbortSignal.any([signal, AbortSignal.timeout(BRIDGE_DISCOVERY_BUDGET_MS)]))
      .then((exe) => exe !== undefined).catch(() => undefined)
    return remember({ ...base, code: 'client-not-running' }, options.signal)
  } catch {
    return remember({ ...base, code: 'probe-failed' }, options.signal)
  }
}

function remember(state: BridgeDiagnosis, callerSignal?: AbortSignal): BridgeDiagnosis {
  // A cancelled caller no longer owns the diagnostics result. Its passive
  // probes may settle later, but must not replace a newer account's diagnosis.
  if (!callerSignal?.aborted) recordBridgeDiagnosis(state)
  return state
}

export interface BridgeEnsureOptions {
  /** Only an explicit true (or the legacy environment opt-in) skips the dialog. */
  autoRestartRunning?: boolean
  /** Background operations cannot ask the user to restart their client. */
  interactive?: boolean
  /** How long the native restart dialog waits for a human answer. Defaults to 120 seconds. */
  confirmTimeoutMs?: number
  signal?: AbortSignal
}

export class BridgeStartupError extends Error {
  constructor(message: string, readonly code: 'BRIDGE_RESTART_REQUIRED' | 'BRIDGE_QUIT_FAILED' = 'BRIDGE_RESTART_REQUIRED') {
    super(message)
    this.name = 'BridgeStartupError'
  }
}

const RESTART_MESSAGE = '检测到豆包已在运行但未开启调试端口。当前签名桥模式需要通过该端口连接豆包，由官方客户端为请求签名。调试端口需要在豆包启动时开启，因此需要退出并重新启动豆包。是否现在重启？'
const MANUAL_MESSAGE = '请保存未完成的内容并手动退出豆包，再重新发起会话；插件会带调试端口启动豆包。'
const RESTART_CHOICE = '退出并重启（带调试端口）'
const MANUAL_CHOICE = '我自己手动退出'
const confirmTimeoutMessage = (timeoutMs: number): string => `未在 ${Math.round(timeoutMs / 1000)} 秒内确认重启豆包。本轮未发送聊天请求。请先保存内容，再完全退出豆包后重试；或再次发起并点击「${RESTART_CHOICE}」。如果没有看到「豆包驿站」确认框，请留意屏幕中央或任务栏的窗口后重试。`

function isConfirmationTimeout(error: unknown): boolean {
  return Boolean(error && typeof error === 'object' && ((error as { killed?: unknown }).killed === true || (error as { code?: unknown }).code === 'ETIMEDOUT'))
}

function probeSignal(signal?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(1200)
  return signal ? AbortSignal.any([signal, timeout]) : timeout
}

async function debugPortAvailable(port: number, signal?: AbortSignal): Promise<boolean> {
  signal?.throwIfAborted()
  const response = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: probeSignal(signal) }).catch(() => undefined)
  await response?.body?.cancel().catch(() => {})
  signal?.throwIfAborted()
  return response?.ok === true
}

interface RunOptions { allowNonZeroExit?: boolean; windowsHide?: boolean }

function run(file: string, args: string[], timeout: number, signal?: AbortSignal, options: RunOptions = {}): Promise<{ stdout: string; stderr: string }> {
  signal?.throwIfAborted()
  return new Promise((resolve, reject) => execFile(file, args, { timeout, signal, windowsHide: options.windowsHide ?? true }, (error, stdout, stderr) => {
    if (signal?.aborted) return reject(signal.reason)
    if (error) {
      const exited = typeof error.code === 'number' && !error.killed && !error.signal
      if (!options.allowNonZeroExit || !exited || !stdout?.trim()) return reject(error)
    }
    resolve({ stdout: String(stdout), stderr: String(stderr) })
  }))
}

/** Windows PowerShell otherwise writes paths in the console's legacy code page. */
function runWindowsDiscovery(script: string, signal?: AbortSignal, options?: RunOptions): Promise<{ stdout: string; stderr: string }> {
  return run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); ${script}`], 6000, signal, options)
}

/** A running process is the best source; install records and known paths follow. */
async function windowsRunningClient(signal?: AbortSignal): Promise<string | undefined> {
  try {
    const { stdout } = await runWindowsDiscovery("Get-Process -Name DoubaoWork,Doubao -ErrorAction SilentlyContinue | Sort-Object @{Expression={if($_.ProcessName -eq 'DoubaoWork'){0}else{1}}} | Select-Object -ExpandProperty Path", signal, { allowNonZeroExit: true })
    for (const executable of stdout.split(/\r?\n/).map(value => value.trim()).filter(Boolean)) {
      if (!win32.isAbsolute(executable) || !/[\\/]Doubao(?:Work)?\.exe$/i.test(executable)) continue
      const client = windowsClientAt(win32.dirname(executable), win32.basename(executable))
      if (client) return client
    }
  } catch { signal?.throwIfAborted() }
  return undefined
}

function registryPath(value: string): string {
  const trimmed = value.trim()
  if (trimmed.startsWith('"')) return trimmed.match(/^"([^"]+)"/)?.[1] ?? ''
  // An unquoted DisplayIcon can contain spaces and a trailing icon index.
  return trimmed.match(/^(.+?\.(?:exe|ico|dll))(?=\s|,-?\d+$|$)/i)?.[1] ?? ''
}

/** The top-level launcher can discard arguments intended for the app executable. */
function windowsClientAt(directory: string, filename: string): string | undefined {
  if (win32.basename(directory).toLowerCase() !== 'app') {
    const app = win32.join(directory, 'app', filename)
    if (existsSync(app)) return app
  }
  const executable = win32.join(directory, filename)
  return existsSync(executable) ? executable : undefined
}

/** The uninstall entry survives after the client is closed and may live on any drive. */
async function windowsInstalledClient(env: NodeJS.ProcessEnv, signal?: AbortSignal): Promise<string | undefined> {
  const roots = new Set([
    env.LOCALAPPDATA, env.ProgramFiles, env['ProgramFiles(x86)'], env.ProgramW6432,
    'C:\\Program Files', 'C:\\Program Files (x86)',
  ].filter((value): value is string => Boolean(value)))
  try {
    // Check Work first: both products may be installed, but one is more likely
    // to have the signed page that this bridge needs. Do not stop at the first
    // registry key; a stale HKCU entry must not hide a valid HKLM install.
    const entries = [
      ['DoubaoWork', 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\DoubaoWork'],
      ['DoubaoWork', 'HKLM:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\DoubaoWork'],
      ['DoubaoWork', 'HKLM:\\Software\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\DoubaoWork'],
      ['Doubao', 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\Doubao'],
      ['Doubao', 'HKLM:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\Doubao'],
      ['Doubao', 'HKLM:\\Software\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\Doubao'],
    ] as const
    // Share one PowerShell startup with drive discovery. Missing registry keys
    // may cause a nonzero exit even after another key produced a valid path.
    const script = `
      $entries=@(${entries.map(([name, key]) => `@{Name='${name}';Key='${key}'}`).join(',')})
      foreach($e in $entries) {
        $p = Get-ItemProperty -LiteralPath $e.Key -ErrorAction SilentlyContinue
        if ($p.DisplayIcon) { Write-Output ($e.Name + '|' + $p.DisplayIcon) }
        if ($p.UninstallString) { Write-Output ($e.Name + '|' + $p.UninstallString) }
      }
      try {
        foreach ($drive in [System.IO.DriveInfo]::GetDrives()) {
          if ($drive.DriveType -eq 'Fixed' -and $drive.IsReady) { Write-Output ('Drive|' + $drive.Name) }
        }
      } catch {}
    `
    const { stdout } = await runWindowsDiscovery(script, signal, { allowNonZeroExit: true })
    for (const line of stdout.split(/\r?\n/)) {
      const drive = /^Drive\|([A-Za-z]:\\)$/.exec(line)?.[1]
      if (drive) {
        roots.add(win32.join(drive, 'Program Files'))
        roots.add(win32.join(drive, 'Program Files (x86)'))
        continue
      }
      const entry = /^(?:(Doubao(?:Work)?)\|)?([^|]+)$/.exec(line)
      if (!entry) continue
      const raw = registryPath(entry[2])
      if (!win32.isAbsolute(raw)) continue
      const filename = /[\\/]Doubao(?:Work)?\.exe$/i.test(raw) ? win32.basename(raw) : `${entry[1] ?? 'Doubao'}.exe`
      const executable = windowsClientAt(win32.dirname(raw), filename)
      if (executable) return executable
    }
  } catch { signal?.throwIfAborted() }
  for (const root of roots) {
    for (const client of ['DoubaoWork', 'Doubao']) {
      const executable = windowsClientAt(win32.join(root, client), `${client}.exe`)
      if (executable) return executable
    }
  }
  return undefined
}

export async function discoverClientExe(platform = process.platform, env = process.env, signal?: AbortSignal): Promise<string | undefined> {
  if (env.DOUBAO_DOCK_CLIENT_PATH && existsSync(env.DOUBAO_DOCK_CLIENT_PATH)) return env.DOUBAO_DOCK_CLIENT_PATH
  if (platform === 'darwin') {
    try {
      const { stdout } = await run('mdfind', ['kMDItemFSName == "Doubao.app"'], 6000, signal)
      for (const app of stdout.split(/\r?\n/).map(value => value.trim()).filter(Boolean)) {
        const executable = posix.join(app, 'Contents', 'MacOS', 'Doubao')
        if (existsSync(executable)) return executable
      }
    } catch { /* Spotlight unavailable; try the running process. */ }
    try {
      const { stdout } = await run('ps', ['-axo', 'command='], 6000, signal)
      const match = stdout.match(/(\/[^\n ]*Doubao\.app\/Contents\/MacOS\/Doubao)(?=\s|$)/)
      if (match && existsSync(match[1])) return match[1]
    } catch { /* Not running; probe the default location below. */ }
  } else if (platform === 'linux') {
    for (const [file, args] of [['which', ['doubao']], ['pgrep', ['-a', 'doubao']]] as const) {
      try {
        const { stdout } = await run(file, [...args], 6000, signal)
        const line = stdout.split(/\r?\n/).map(value => value.trim()).find(Boolean)
        const executable = line?.split(/\s+/)[0]
        if (executable && existsSync(executable)) return executable
      } catch { /* Try the next probe. */ }
    }
  } else if (platform === 'win32') {
    // Doubao may be installed on D: or another custom drive. The running process
    // path and the uninstall record are authoritative; Program Files roots are
    // only a fallback.
    const running = await windowsRunningClient(signal)
    if (running) return running
    return windowsInstalledClient(env, signal)
  }
  const fallback = platform === 'darwin' ? '/Applications/Doubao.app/Contents/MacOS/Doubao' : platform === 'linux' ? '/opt/Doubao/doubao' : undefined
  return fallback && existsSync(fallback) ? fallback : undefined
}

/** Restarting the client is opt-in: a plugin hosted inside it would quit too. */
export function bridgeRestartAllowed(env: NodeJS.ProcessEnv = process.env): boolean {
  return /^(1|true|yes|on)$/i.test((env.DOUBAO_DOCK_BRIDGE_RESTART ?? '').trim())
}

async function clientRunning(platform = process.platform, signal?: AbortSignal): Promise<boolean> {
  signal?.throwIfAborted()
  let running = false
  if (platform === 'win32') {
    try { const { stdout } = await run('tasklist', ['/NH'], 15_000, signal); running = /(?:^|\s)Doubao(?:Work)?\.exe(?:\s|$)/im.test(stdout) }
    catch { signal?.throwIfAborted(); throw new BridgeStartupError('无法确认豆包是否已在运行，已停止自动启动。请检查系统进程查询权限后重试。') }
  } else {
    try { await run('pgrep', ['-x', platform === 'linux' ? 'doubao' : 'Doubao'], 5000, signal); running = true }
    catch (error) {
      signal?.throwIfAborted()
      if ((error as { code?: unknown }).code !== 1) throw new BridgeStartupError('无法确认豆包是否已在运行，已停止自动启动。请检查系统进程查询权限后重试。')
    }
  }
  signal?.throwIfAborted()
  return running
}

async function confirmRestart(platform: NodeJS.Platform, signal?: AbortSignal, timeoutMs = DEFAULT_BRIDGE_CONFIRM_TIMEOUT_MS): Promise<boolean> {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0 || timeoutMs > 2_147_483_647) throw new BridgeStartupError('重启确认超时时间无效。')
  timeoutMs = Math.floor(timeoutMs)
  const message = `${RESTART_MESSAGE}\n请先保存未完成的内容；退出会影响豆包中的其他会话。`
  try {
    if (platform === 'darwin') {
      const script = `activate\nreturn button returned of (display dialog ${JSON.stringify(message)} with title "豆包驿站" buttons {${JSON.stringify(MANUAL_CHOICE)}, ${JSON.stringify(RESTART_CHOICE)}} default button ${JSON.stringify(MANUAL_CHOICE)} cancel button ${JSON.stringify(MANUAL_CHOICE)})`
      const { stdout } = await run('osascript', ['-e', script], timeoutMs, signal)
      return stdout.trim() === RESTART_CHOICE
    }
    if (platform === 'win32') {
      // All strings are constants; the process path and user input never enter code.
      const script = `Add-Type -AssemblyName System.Windows.Forms; $form = New-Object System.Windows.Forms.Form; $form.Text = '豆包驿站'; $form.Width = 570; $form.Height = 250; $form.StartPosition = 'CenterScreen'; $form.TopMost = $true; $form.ShowInTaskbar = $true; $form.Add_Shown({$form.Activate()}); $label = New-Object System.Windows.Forms.Label; $label.Text = '${message}'; $label.SetBounds(20,20,520,120); $form.Controls.Add($label); $manual = New-Object System.Windows.Forms.Button; $manual.Text = '${MANUAL_CHOICE}'; $manual.SetBounds(20,150,180,35); $manual.DialogResult = 'Cancel'; $form.Controls.Add($manual); $restart = New-Object System.Windows.Forms.Button; $restart.Text = '${RESTART_CHOICE}'; $restart.SetBounds(220,150,290,35); $restart.DialogResult = 'OK'; $form.Controls.Add($restart); $form.AcceptButton = $manual; $form.CancelButton = $manual; if ($form.ShowDialog() -eq 'OK') { Write-Output 'restart' }`
      // windowsHide sets SW_HIDE for the process's first window, including this
      // WinForms dialog. Keep the confirmation visible while other probes stay hidden.
      const { stdout } = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-STA', '-Command', script], timeoutMs, signal, { windowsHide: false })
      return stdout.trim() === 'restart'
    }
    for (const [file, args] of [
      ['zenity', ['--question', '--title=豆包驿站', `--text=${message}`, `--ok-label=${RESTART_CHOICE}`, `--cancel-label=${MANUAL_CHOICE}`, '--default-cancel']],
      ['kdialog', ['--title', '豆包驿站', '--yesno', message, '--yes-label', RESTART_CHOICE, '--no-label', MANUAL_CHOICE, '--defaultno']],
    ] as const) {
      try { await run(file, [...args], timeoutMs, signal); return true }
      catch (error) {
        signal?.throwIfAborted()
        if (isConfirmationTimeout(error)) throw new BridgeStartupError(confirmTimeoutMessage(timeoutMs), 'BRIDGE_RESTART_REQUIRED')
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return false
      }
    }
  } catch (error) {
    signal?.throwIfAborted()
    if (error instanceof BridgeStartupError) throw error
    if (isConfirmationTimeout(error)) throw new BridgeStartupError(confirmTimeoutMessage(timeoutMs), 'BRIDGE_RESTART_REQUIRED')
  }
  return false
}

async function stopExistingClient(platform: NodeJS.Platform, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted()
  try {
    if (platform === 'darwin') await run('osascript', ['-e', 'tell application "Doubao" to quit'], 5000, signal)
    else if (platform === 'win32') await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', 'Get-Process -Name DoubaoWork,Doubao -ErrorAction SilentlyContinue | ForEach-Object { [void]$_.CloseMainWindow() }'], 5000, signal)
    else await run('pkill', ['-TERM', '-x', 'doubao'], 5000, signal)
  } catch { signal?.throwIfAborted() }
  for (let index = 0; index < 25; index++) {
    if (!await clientRunning(platform, signal)) return
    await delay(200, undefined, { signal })
  }
  // Only clean up a confirmed headless client group after the authorized
  // graceful restart fails. A visible main process protects its renderer
  // children too, across both executable names; killing only the headless
  // children can still lose user work.
  if (platform === 'win32') {
    let clientForceRequested = false
    try {
      const { stdout } = await runWindowsDiscovery("$ErrorActionPreference = 'Stop'; $processes = @(Get-Process -Name DoubaoWork,Doubao -ErrorAction SilentlyContinue); $handles = @(foreach($p in $processes){$p.Refresh(); $p.MainWindowHandle.ToInt64()}); ConvertTo-Json -InputObject $handles -Compress", signal)
      const handles: unknown = JSON.parse(stdout)
      if (Array.isArray(handles) && handles.length > 0 && handles.every(handle => handle === 0)) {
        // Recheck the whole group in the command that terminates it, then use
        // those exact process objects rather than reselecting by name.
        const result = await runWindowsDiscovery("$ErrorActionPreference = 'Stop'; $processes = @(Get-Process -Name DoubaoWork,Doubao -ErrorAction SilentlyContinue); foreach($p in $processes){$p.Refresh(); if($p.MainWindowHandle -ne [IntPtr]::Zero){return}}; if($processes.Count -gt 0){$processes | Stop-Process -Force -ErrorAction Stop; Write-Output 'stopped'}", signal)
        clientForceRequested = result.stdout.trim() === 'stopped'
      }
    } catch { signal?.throwIfAborted() }
    if (clientForceRequested) {
      for (let index = 0; index < 25; index++) {
        if (!await clientRunning(platform, signal)) return
        await delay(200, undefined, { signal })
      }
    }
  }
  // Manual exit can finish during the last wait or either cleanup query.
  if (!await clientRunning(platform, signal)) return
  throw new BridgeStartupError(platform === 'win32'
    ? '豆包客户端尚未退出，已停止重启。请先保存内容，再从系统托盘菜单完全退出豆包；若仍报错，请检查任务管理器中的 Doubao.exe / DoubaoWork.exe 残留进程及进程查询权限后重试。'
    : '豆包客户端尚未退出，已停止重启。请先保存内容并手动退出客户端，再重新发起会话。', 'BRIDGE_QUIT_FAILED')
}

async function waitForClient(port: number, tries: number, signal?: AbortSignal): Promise<boolean> {
  for (let index = 0; index < tries; index++) {
    signal?.throwIfAborted()
    if (await bridgeAvailable(port, signal)) return true
    await delay(400, undefined, { signal })
  }
  // The chat target may finish loading during the final wait.
  return bridgeAvailable(port, signal)
}

/** Probe before discovery or process changes, and ask before restarting by default. */
export async function launchClient(port = DEFAULT_BRIDGE_PORT, platform = process.platform, env = process.env, options: BridgeEnsureOptions = {}): Promise<boolean> {
  const { signal } = options
  signal?.throwIfAborted()
  if (await debugPortAvailable(port, signal)) return waitForClient(port, 30, signal)
  let approvedRestart = false
  if (await clientRunning(platform, signal)) {
    const autoRestart = options.autoRestartRunning ?? bridgeRestartAllowed(env)
    if (!autoRestart) {
      if (options.interactive === false) return false
      if (!await confirmRestart(platform, signal, options.confirmTimeoutMs)) throw new BridgeStartupError(`${RESTART_MESSAGE}${MANUAL_MESSAGE}`)
    }
    approvedRestart = true
  }
  signal?.throwIfAborted()
  // Discover before requesting exit, so a missing executable never leaves the app closed.
  const executable = await discoverClientExe(platform, env, signal).catch(() => undefined)
  signal?.throwIfAborted()
  if (!executable) return false
  // The user may have quit or reopened the app while the dialog was visible.
  if (await debugPortAvailable(port, signal)) return waitForClient(port, 30, signal)
  if (approvedRestart && await clientRunning(platform, signal)) await stopExistingClient(platform, signal)
  signal?.throwIfAborted()
  if (await debugPortAvailable(port, signal)) return waitForClient(port, 30, signal)
  // Never race a still-running client, including one opened during discovery.
  if (await clientRunning(platform, signal)) {
    if (options.interactive === false) return false
    throw new BridgeStartupError(`${RESTART_MESSAGE}${MANUAL_MESSAGE}`)
  }
  signal?.throwIfAborted()
  try {
    const child = spawn(executable, ['--remote-debugging-address=127.0.0.1', `--remote-debugging-port=${port}`], { detached: true, stdio: 'ignore', windowsHide: false, shell: false })
    child.on('error', () => { /* waitForClient reports a launch failure. */ })
    child.unref()
  } catch { return false }
  return waitForClient(port, 30, signal)
}

type BridgeAttempt = { promise: Promise<boolean>; at: number; pending: boolean; interactive: boolean; autoRestart: boolean; signal?: AbortSignal }
const attempts = new Map<number, BridgeAttempt>()

export function forgetBridgeAttempts(): void { attempts.clear() }

type EnsureBridgeOptions = BridgeEnsureOptions & {
  launch?: (port: number, options?: BridgeEnsureOptions) => Promise<boolean>
  available?: (port: number) => Promise<boolean>
  retryMs?: number
}

function awaitAttempt(promise: Promise<boolean>, signal?: AbortSignal): Promise<boolean> {
  signal?.throwIfAborted()
  if (!signal) return promise
  return new Promise((resolve, reject) => {
    const abort = (): void => { signal.removeEventListener('abort', abort); reject(signal.reason) }
    signal.addEventListener('abort', abort, { once: true })
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort))
  })
}

/** Share an in-flight dialog/launch; an interactive retry can follow a background miss. */
export async function ensureBridge(port = DEFAULT_BRIDGE_PORT, options: EnsureBridgeOptions = {}): Promise<boolean> {
  options.signal?.throwIfAborted()
  if (options.available) {
    if (await options.available(port).catch(() => false)) return true
  } else if (await debugPortAvailable(port, options.signal)) return waitForClient(port, 30, options.signal)
  options.signal?.throwIfAborted()
  const interactive = options.interactive !== false
  const autoRestart = options.autoRestartRunning ?? bridgeRestartAllowed()
  const now = Date.now()
  let cached = attempts.get(port)
  // A failed launch does not describe a client the user opened since then.
  // Interactive sessions must detect that state and offer the restart choices.
  if (cached && !cached.pending && interactive && !options.available) {
    const running = await clientRunning(process.platform, options.signal)
    // Another session may already have replaced the failed attempt while the
    // process query was running. Join that attempt instead of opening a dialog twice.
    if (attempts.get(port) !== cached) return ensureBridge(port, options)
    if (running) { attempts.delete(port); cached = undefined }
  }
  if (cached && (cached.pending || (now - cached.at < (options.retryMs ?? 30_000) && (!interactive || cached.interactive) && (!autoRestart || cached.autoRestart)))) {
    let ready: boolean
    try { ready = await awaitAttempt(cached.promise, options.signal) }
    catch (error) {
      options.signal?.throwIfAborted()
      // A different session owned the shared launch and cancelled it. The live
      // session still needs its own preflight before it can dispatch a request.
      if (cached.signal?.aborted || (error instanceof Error && error.name === 'AbortError')) return ensureBridge(port, { ...options, retryMs: 0 })
      if (!interactive && error instanceof BridgeStartupError) return false
      throw error
    }
    options.signal?.throwIfAborted()
    if (!ready && interactive && !cached.interactive) return ensureBridge(port, { ...options, retryMs: 0 })
    return ready
  }
  const entry: BridgeAttempt = { promise: Promise.resolve(false), at: now, pending: true, interactive, autoRestart, signal: options.signal }
  // Defer until the map entry exists, including when an injected launcher throws synchronously.
  entry.promise = Promise.resolve().then(async () => {
    try {
      const ready = await (options.launch ?? ((value, launchOptions) => launchClient(value, process.platform, process.env, launchOptions)))(port, options)
      if (ready && attempts.get(port) === entry) attempts.delete(port)
      return ready
    } catch (error) {
      if (error instanceof BridgeStartupError || options.signal?.aborted || (error instanceof Error && error.name === 'AbortError')) {
        if (attempts.get(port) === entry) attempts.delete(port)
        throw error
      }
      return false
    } finally { entry.pending = false; entry.at = Date.now() }
  })
  attempts.set(port, entry)
  return awaitAttempt(entry.promise, options.signal)
}

interface CdpMessage { id?: number; result?: Record<string, unknown>; error?: { message?: string }; method?: string; params?: Record<string, unknown> }

/** Fetch interception belongs to one operation at a time on a shared signer. */
const signerLeases = new Map<number, Promise<void>>()
async function acquireSignerLease(port: number, signal?: AbortSignal): Promise<() => void> {
  signal?.throwIfAborted()
  const previous = signerLeases.get(port) ?? Promise.resolve()
  let release!: () => void
  const current = new Promise<void>(resolve => { release = resolve })
  const tail = previous.then(() => current)
  signerLeases.set(port, tail)
  let abort: (() => void) | undefined
  try {
    await (signal ? Promise.race([previous, new Promise<never>((_resolve, reject) => {
      abort = () => reject(signal.reason)
      signal.addEventListener('abort', abort, { once: true })
      if (signal.aborted) abort()
    })]) : previous)
    signal?.throwIfAborted()
  } catch (error) {
    release()
    void tail.then(() => { if (signerLeases.get(port) === tail) signerLeases.delete(port) })
    throw error
  }
  finally { if (abort) signal?.removeEventListener('abort', abort) }
  let released = false
  return () => {
    if (released) return
    released = true; release()
    if (signerLeases.get(port) === tail) signerLeases.delete(port)
  }
}

class Cdp {
  private nextId = 0
  private closed = false
  private readonly pending = new Map<number, { resolve: (value: Record<string, unknown>) => void; reject: (error: Error) => void; cleanup: () => void }>()
  private readonly listeners = new Set<(message: CdpMessage) => void>()
  constructor(private readonly socket: WebSocket, private readonly release?: () => void) {
    socket.addEventListener('message', event => {
      if (typeof event.data !== 'string') return
      let message: CdpMessage
      try { message = JSON.parse(event.data) as CdpMessage } catch { return }
      if (message.id !== undefined && this.pending.has(message.id)) {
        const request = this.pending.get(message.id)!
        this.pending.delete(message.id); request.cleanup()
        if (message.error) request.reject(new Error(message.error.message ?? 'cdp error'))
        else request.resolve(message.result ?? {})
        return
      }
      for (const listener of this.listeners) listener(message)
    })
    socket.addEventListener('close', () => {
      this.closed = true
      this.release?.()
      for (const request of this.pending.values()) { request.cleanup(); request.reject(new Error('cdp socket closed')) }
      this.pending.clear()
      for (const listener of this.listeners) listener({ method: '__closed' })
    })
  }
  send(method: string, params: Record<string, unknown> = {}, signal?: AbortSignal, timeoutMs: number | null = 15_000): Promise<Record<string, unknown>> {
    signal?.throwIfAborted()
    if (this.closed) return Promise.reject(new Error('cdp socket closed'))
    const id = ++this.nextId
    return new Promise((resolve, reject) => {
      const cleanup = (): void => { clearTimeout(timer); signal?.removeEventListener('abort', abort) }
      const abort = (): void => { this.pending.delete(id); cleanup(); reject(signal?.reason ?? new Error('aborted')) }
      const timer = timeoutMs === null ? undefined : setTimeout(() => { this.pending.delete(id); cleanup(); reject(params.awaitPromise ? new BridgeTimeoutError() : new Error(`cdp timeout: ${method}`)) }, timeoutMs)
      timer?.unref?.()
      this.pending.set(id, { resolve, reject, cleanup })
      signal?.addEventListener('abort', abort, { once: true })
      try { this.socket.send(JSON.stringify({ id, method, params })) }
      catch (error) { this.pending.delete(id); cleanup(); reject(error as Error) }
    })
  }
  on(listener: (message: CdpMessage) => void): () => void { this.listeners.add(listener); return () => { this.listeners.delete(listener) } }
  releaseLease(): void { this.release?.() }
  close(): void { try { this.socket.close() } catch { /* already gone */ } finally { this.release?.() } }
}

async function connect(port: number, signal?: AbortSignal, exclusive: boolean | 'account-menu' = false): Promise<Cdp | undefined> {
  signal?.throwIfAborted()
  const release = exclusive ? await acquireSignerLease(port, signal) : undefined
  try {
  const list = await listTargets(port, signal)
  signal?.throwIfAborted()
  const target = pickTarget(list)
  const url = target?.webSocketDebuggerUrl
  if (typeof url !== 'string' || !url) { release?.(); return undefined }
  if (exclusive === 'account-menu') {
    // A client-wide mutation must not guess between multiple signing pages
    // or operate a web tab. The page program checks the live URL again.
    const endpoint = new URL(url)
    if (!Array.isArray(list) || list.filter(item => pickTarget([item])).length !== 1
      || typeof target?.url !== 'string' || new URL(target.url).protocol === 'https:'
      || endpoint.protocol !== 'ws:' || !['127.0.0.1', 'localhost', '[::1]'].includes(endpoint.hostname)
      || endpoint.username || endpoint.password || Number(endpoint.port || 80) !== port) {
      release?.()
      return undefined
    }
  }
  const socket = new WebSocket(url)
  await new Promise<void>((resolve, reject) => {
    const cleanup = (): void => { clearTimeout(timer); signal?.removeEventListener('abort', abort); socket.removeEventListener('open', opened); socket.removeEventListener('error', failed) }
    const abort = (): void => { cleanup(); socket.close(); reject(signal?.reason ?? new Error('aborted')) }
    const opened = (): void => { cleanup(); resolve() }
    const failed = (): void => { cleanup(); socket.close(); reject(new Error('cdp connect failed')) }
    const timer = setTimeout(() => { cleanup(); socket.close(); reject(new Error('cdp connect timeout')) }, 5000)
    socket.addEventListener('open', opened, { once: true })
    socket.addEventListener('error', failed, { once: true })
    signal?.addEventListener('abort', abort, { once: true })
    if (signal?.aborted) abort()
  })
  if (signal?.aborted) { socket.close(); signal.throwIfAborted() }
  return new Cdp(socket, release)
  } catch (error) { release?.(); throw error }
}

/**
 * Where a guarded request's credentials were observed.
 *
 * `request` is the ordinary case: the page's own fetch carries the cookie.
 * `store` reads the same target's cookie jar over CDP for a special-origin page
 * and pins that snapshot to both requests (PR #22 / issue #18's follow-up).
 * `unbound` reports a failed binding attempt. No request is released without
 * credentials that can be fixed at the network interception point.
 */
export type BridgeCredentialBinding = 'request' | 'store' | 'unbound'

/** What one paused request could prove about the account behind it. */
type CredentialObservation =
  | { kind: 'credential'; source: 'request' | 'store'; cookie: string; fingerprint: string; authorization: string | undefined }
  | { kind: 'unbound' }
  | { kind: 'refused' }

let lastBinding: BridgeCredentialBinding | undefined

/** The binding the most recent guarded operation used, for the 诊断 report. */
export function lastCredentialBinding(): BridgeCredentialBinding | undefined {
  return lastBinding
}

/** Test hook: forget the last binding. */
export function resetCredentialBinding(): void {
  lastBinding = undefined
}

/** Bind both HTTP requests to the credentials actually verified by the server.
 * The marker is removed before dispatch; only this operation's requests change.
 * HttpOnly cookies stay in memory and never enter page results or diagnostics.
 */
async function guardPageCredentials(cdp: Cdp, url: string, token: string, requireBusiness: boolean, signal?: AbortSignal, onDispatch?: () => void): Promise<{ assertNoFailure(): void; assertComplete(): void; seal(): void; close(): Promise<void> }> {
  const target = new URL(url)
  const identity = new URL(PATHS.identity, 'https://www.doubao.com')
  let credentials: string | undefined, loginFingerprint: string | undefined, authorization: string | undefined
  let identitySeen = false, businessSeen = false, released = false, closed = false, failure: Error | undefined
  let binding: BridgeCredentialBinding | undefined
  const pending = new Set<string>()
  const loginCookies = (cookie: string): string | undefined => {
    // sid_guard includes expiry metadata and can refresh after the identity
    // response without changing accounts. Compare stable login cookies for
    // both sources; the complete verified Cookie is still pinned at dispatch.
    const pairs = cookie.split(';').map(value => value.trim()).filter(value => /^(?:sessionid(?:_ss)?|sid_tt|uid_tt(?:_ss)?)=/i.test(value)).sort()
    if (!pairs.some(value => /^(?:sessionid(?:_ss)?|sid_tt)=\S+$/i.test(value))) return undefined
    return createHash('sha256').update(pairs.join(';')).digest('hex')
  }
  /**
   * Read URL-scoped HttpOnly cookies from this target's browser context. Do not
   * fall back to another profile / the default Storage context: its credentials
   * need not belong to the page whose official hook signs this operation.
   *
   * `sid_guard` is deliberately excluded from the comparison for both cookie
   * sources. Its expiry can refresh mid-turn without an account change. The
   * full server-verified snapshot, including sid_guard, remains pinned.
   */
  const storeCredentials = async (requestUrl: string): Promise<{ cookie: string; fingerprint: string } | undefined> => {
    try {
      const result = await cdp.send('Network.getCookies', { urls: [requestUrl] }, signal, 5_000)
      const list = record(result)?.cookies
      if (!Array.isArray(list)) return undefined
      const pairs: string[] = []
      const loginNames = new Set<string>()
      for (const entry of list) {
        const cookie = record(entry)
        const name = typeof cookie?.name === 'string' ? cookie.name : undefined
        const value = typeof cookie?.value === 'string' ? cookie.value : undefined
        // Reject malformed snapshots rather than dropping ambiguous credentials
        // or allowing a jar value to inject a second cookie / HTTP header.
        if (name === undefined || value === undefined || !/^[!#$%&'*+.^_`|~0-9a-z-]+$/i.test(name) || /[^\x20-\x7e]|;/.test(value)) return undefined
        if (/^(?:sessionid(?:_ss)?|sid_guard|sid_tt|uid_tt(?:_ss)?)$/i.test(name)) {
          // CDP does not promise Cookie-header ordering across domain / path /
          // partition scopes. Never choose one of two same-name login cookies.
          if (loginNames.has(name.toLowerCase())) return undefined
          loginNames.add(name.toLowerCase())
        }
        pairs.push(`${name}=${value}`)
      }
      const cookie = pairs.join('; ')
      if (cookie.length > 131_072) return undefined
      const fingerprint = loginCookies(cookie)
      return fingerprint === undefined ? undefined : { cookie, fingerprint }
    } catch { return undefined }
  }
  /**
   * Is the guarded page a special-origin client surface?
   *
   * Only such a page can be structurally unable to attach cookies: the renderer
   * has no document.cookie for an https origin, and the network stack refuses to
   * attach cookies for a special-scheme initiator. An `https://www.doubao.com`
   * page that sends no cookie has had its credentials stripped instead, and that
   * must keep stopping the dispatch.
   *
   * Checked once per operation. The in-page guard already restricts the page to
   * `https://www.doubao.com`, `doubao:`/`chrome:` `doubao-chat`, or the exact
   * `doubaowork:`/`chrome:` `doubaowork-chat` surface, so reading only the
   * scheme here cannot widen what an operation accepts.
   */
  let specialOrigin: Promise<boolean> | undefined
  const specialOriginPage = (): Promise<boolean> => {
    specialOrigin ??= cdp.send('Runtime.evaluate', {
      expression: `(() => { try { return String(window.location.protocol) } catch (e) { return '' } })()`,
      returnByValue: true,
    }, signal, 5_000).then((result) => {
      const value = record(record(result)?.result)?.value
      return typeof value === 'string' && (value === 'chrome:' || value === 'doubao:' || value === 'doubaowork:')
    }).catch(() => false)
    return specialOrigin
  }
  /** Decide where this request's credentials come from, or refuse to dispatch. */
  const observe = async (entries: Array<[string, string]>, requestUrl: string): Promise<CredentialObservation> => {
    const cookie = entries.find(([name]) => name.toLowerCase() === 'cookie')?.[1]
    const requestAuthorization = entries.find(([name]) => name.toLowerCase() === 'authorization')?.[1]
    if (cookie !== undefined) {
      if (cookie.length > 131_072 || /[\r\n]/.test(cookie)) return { kind: 'refused' }
      const fingerprint = loginCookies(cookie)
      if (fingerprint === undefined) return { kind: 'refused' }
      return { kind: 'credential', source: 'request', cookie, fingerprint, authorization: requestAuthorization }
    }
    // No Cookie header at all: only a special-origin page can be structurally
    // unable to send one.
    if (!await specialOriginPage()) return { kind: 'refused' }
    const stored = await storeCredentials(requestUrl)
    if (stored === undefined) return { kind: 'unbound' }
    return { kind: 'credential', source: 'store', ...stored, authorization: requestAuthorization }
  }
  const off = cdp.on(message => {
    if (message.method === '__closed') { closed = true; return }
    if (message.method !== 'Fetch.requestPaused') return
    const params = record(message.params), request = record(params?.request), rawHeaders = record(request?.headers)
    const requestId = typeof params?.requestId === 'string' ? params.requestId : undefined
    if (!requestId || !rawHeaders) return
    const entries = Object.entries(rawHeaders).filter((item): item is [string, string] => typeof item[1] === 'string')
    const marker = entries.find(([name]) => name.toLowerCase() === CREDENTIAL_MARKER_HEADER)?.[1]
    if (marker !== `${token}:identity` && marker !== `${token}:business`) {
      let protectedPath = false
      try {
        const actual = new URL(String(request?.url))
        protectedPath = [identity, target].some(expected => actual.origin === expected.origin && actual.pathname === expected.pathname)
      } catch { /* A malformed matching request cannot prove a safe dispatch. */ }
      if (protectedPath) {
        // A preload hook may rebuild only business headers and drop our marker.
        // Never let that path bypass credential pinning. During this short
        // preparation window a concurrent official request to the same path is
        // also rejected; unrelated paths retain their original requests.
        failure ??= new BridgeIdentityError('BRIDGE_IDENTITY_UNCONFIRMED')
        pending.add(requestId)
        void cdp.send('Fetch.failRequest', { requestId, errorReason: 'Aborted' }).catch(() => {}).finally(() => pending.delete(requestId))
      } else void cdp.send('Fetch.continueRequest', { requestId }).catch(() => {})
      return
    }
    pending.add(requestId)
    void (async () => {
      try {
        signal?.throwIfAborted()
        const actual = new URL(String(request?.url))
        const isIdentity = marker === `${token}:identity`
        const expected = isIdentity ? identity : target
        if (actual.origin !== expected.origin || actual.pathname !== expected.pathname || (isIdentity && request?.method !== 'GET')) throw new BridgeIdentityError('BRIDGE_IDENTITY_UNCONFIRMED')
        const observation = await observe(entries, actual.href)
        // Even the request-header path yields a microtask here. Cancellation,
        // cleanup or a concurrent protected request must win before intent is
        // recorded or this paused request is released.
        signal?.throwIfAborted()
        if (failure) throw failure
        if (closed || released || !pending.has(requestId)) throw new BridgeIdentityError('BRIDGE_IDENTITY_UNCONFIRMED')
        if (observation.kind === 'unbound') {
          lastBinding = 'unbound'
          throw new BridgeIdentityError('BRIDGE_IDENTITY_UNCONFIRMED')
        }
        if (observation.kind === 'refused') throw new BridgeIdentityError('BRIDGE_IDENTITY_UNCONFIRMED')
        const requestAuthorization = observation.authorization
        if (isIdentity) {
          if (identitySeen) throw new BridgeIdentityError('BRIDGE_IDENTITY_UNCONFIRMED')
          identitySeen = true
          binding = observation.source
          credentials = observation.cookie
          loginFingerprint = observation.fingerprint
          authorization = requestAuthorization
          lastBinding = binding
          // A hook that discards the operation marker must fail before the
          // renderer can dispatch business work after its identity response.
          await cdp.send('Runtime.evaluate', { expression: `window[${JSON.stringify(`__dshDoubaoCredential_${token}`)}] = true`, returnByValue: true }, signal)
        } else {
          if (!identitySeen || businessSeen) throw new BridgeIdentityError('BRIDGE_IDENTITY_UNCONFIRMED')
          // The business request must still ride the credentials the identity
          // request proved. Two refusals are separated from a mismatch on
          // purpose: credentials that vanished mid-operation are "identity not
          // confirmed", credentials that changed are "another account".
          if (observation.source !== binding || credentials === undefined || loginFingerprint === undefined) throw new BridgeIdentityError('BRIDGE_IDENTITY_UNCONFIRMED')
          if (observation.fingerprint !== loginFingerprint) throw new BridgeIdentityError('BRIDGE_ACCOUNT_MISMATCH')
          if (requestAuthorization !== authorization) throw new BridgeIdentityError('BRIDGE_ACCOUNT_MISMATCH')
          businessSeen = true
        }
        // Explicit headers freeze the verified cookie even if the global jar
        // changes between this comparison and Fetch.continueRequest dispatch.
        // Store observations must pin the full snapshot too: comparing hashes
        // alone leaves a read-then-switch window before actual network dispatch.
        const stripped = [CREDENTIAL_MARKER_HEADER, 'cookie', 'authorization']
        const headers = entries.filter(([name]) => !stripped.includes(name.toLowerCase())).map(([name, value]) => ({ name, value }))
        headers.push({ name: 'Cookie', value: credentials! })
        if (authorization !== undefined) headers.push({ name: 'Authorization', value: authorization })
        // Commit the caller's durable intent after all bridge preparation and
        // identity checks, but before the browser can release this request.
        signal?.throwIfAborted()
        if (failure) throw failure
        if (closed) throw new BridgeIdentityError('BRIDGE_IDENTITY_UNCONFIRMED')
        if (!isIdentity) onDispatch?.()
        await cdp.send('Fetch.continueRequest', { requestId, headers }, signal)
        if (!isIdentity || !requireBusiness) {
          // Credentials are immutable once this request has continued. The
          // stream may remain open while stop/ACK or read-only requests need
          // their own signer lease; do not hold the lease through response EOF.
          await cdp.send('Fetch.disable', {}, signal)
          released = true; off(); cdp.releaseLease()
        }
      } catch (error) {
        // A CDP command may fail before or after the request was released. Keep
        // its concrete failure so the caller can conservatively settle intent.
        if (error instanceof Error) failure ??= error
        else failure ??= new Error('The intercepted page request could not be continued.')
        await cdp.send('Fetch.failRequest', { requestId, errorReason: 'Aborted' }).catch(() => {})
      } finally { pending.delete(requestId) }
    })()
  })
  try {
    await cdp.send('Fetch.enable', { patterns: [...new Set([`${identity.origin}${identity.pathname}*`, `${target.origin}${target.pathname}*`])].map(urlPattern => ({ urlPattern, requestStage: 'Request' })) }, signal)
    // A new operation reports its own binding: a stale one from the previous
    // turn would describe a failure it has nothing to do with.
    lastBinding = undefined
  } catch (error) { off(); throw new BridgeIdentityError('BRIDGE_IDENTITY_UNCONFIRMED') }
  return {
    // Cleanup may await a renderer that has already timed out. Seal synchronously
    // before that wait so a late cookie observation cannot register new intent.
    seal() { closed = true },
    assertNoFailure() { if (failure) throw failure },
    assertComplete() {
      if (failure) throw failure
      if (!identitySeen || (requireBusiness && !businessSeen)) throw new BridgeIdentityError('BRIDGE_IDENTITY_UNCONFIRMED')
    },
    async close() {
      closed = true
      off()
      const cleanup = AbortSignal.timeout(1000)
      await Promise.all([...pending].map(requestId => cdp.send('Fetch.failRequest', { requestId, errorReason: 'Aborted' }, cleanup).catch(() => {})))
      if (!released) await cdp.send('Fetch.disable', {}, cleanup).catch(() => {})
      await cdp.send('Runtime.evaluate', { expression: `delete window[${JSON.stringify(`__dshDoubaoCredential_${token}`)}]`, returnByValue: true }, cleanup).catch(() => {})
      credentials = undefined; loginFingerprint = undefined; authorization = undefined
    },
  }
}

/** Release only this request's page state, even when its caller has cancelled. */
async function cleanupPageRequest(cdp: Cdp, session: string, binding?: string): Promise<void> {
  const signal = AbortSignal.timeout(1000)
  try {
    const expression = `try { window.${session}?.cancel?.() } finally { delete window.${session}; ${binding ? `delete window.${binding};` : ''} }`
    await cdp.send('Runtime.evaluate', { expression, returnByValue: true }, signal)
  } catch { /* A closed or unresponsive page must not delay generation cleanup. */ }
  if (binding) {
    try { await cdp.send('Runtime.removeBinding', { name: binding }, signal) }
    catch { /* Closing the CDP session also releases its native bindings. */ }
  }
}

/** Bound bytes inside the renderer before any response is serialized over CDP. */
function pageResponseReaderProgram(): string {
  return `const readText = async (response, maxBytes) => {
    ctl.signal.throwIfAborted()
    if (!response.body) return ''
    const reader = response.body.getReader()
    const decoder = new TextDecoder()
    const parts = []
    let bytes = 0, complete = false
    let abort
    const cancelled = new Promise((_, reject) => {
      abort = () => reject(ctl.signal.reason)
      ctl.signal.addEventListener('abort', abort, { once: true })
    })
    try {
      ctl.signal.throwIfAborted()
      for (;;) {
        const { done, value } = await Promise.race([reader.read(), cancelled])
        if (done) { complete = true; break }
        bytes += value.byteLength
        if (bytes > maxBytes) throw new Error('Response body exceeds the byte limit.')
        parts.push(decoder.decode(value, { stream: true }))
      }
      ctl.signal.throwIfAborted()
      parts.push(decoder.decode())
      return parts.join('')
    } finally {
      ctl.signal.removeEventListener('abort', abort)
      if (!complete) void reader.cancel().catch(() => {})
      reader.releaseLock()
    }
  }`
}

/** Runs in the very execution context that will dispatch the business fetch. */
function pageIdentityGuard(url: string, expectedUserId?: string, preserveRefusal = false, credentialToken?: string): { program: string; reuse: boolean } {
  if (expectedUserId === undefined) return { program: '', reuse: false }
  let official = false, reuse = false
  const identityUrl = new URL(PATHS.identity, 'https://www.doubao.com')
  try {
    const target = new URL(url)
    official = target.origin === 'https://www.doubao.com' && !target.username && !target.password
    reuse = official && target.pathname === PATHS.identity
    const aid = target.searchParams.get('aid')
    if (aid) identityUrl.searchParams.set('aid', aid)
    identityUrl.searchParams.set('device_platform', 'web')
  } catch { /* A guarded request with an invalid URL stops before any fetch. */ }
  const expectedValid = typeof expectedUserId === 'string' && expectedUserId.length > 0 && expectedUserId.length <= 200 && !/[\u0000-\u001f\u007f]/.test(expectedUserId)
  return { reuse, program: `
    const identityFailure = (code = 'BRIDGE_IDENTITY_UNCONFIRMED') => { const error = new Error(code); error.bridgeIdentityCode = code; return error }
    let page
    try { page = new URL(window.location.href) } catch { throw identityFailure() }
    const officialPage = !page.username && !page.password && (page.origin === 'https://www.doubao.com'
      || ((page.protocol === 'doubao:' || page.protocol === 'chrome:') && page.hostname === 'doubao-chat' && !page.port)
      || (page.protocol === 'doubaowork:' && page.hostname === 'doubaowork-chat' && !page.port)
      || (page.protocol === 'chrome:' && page.hostname === 'doubaowork-chat' && !page.port))
    if (!${JSON.stringify(official && expectedValid)} || !officialPage) throw identityFailure()
    let verifiedIdentityResult
    try {
      ctl.signal.throwIfAborted()
      const identityResponse = await fetch(${JSON.stringify(reuse ? url : identityUrl.toString())}, { method: 'GET', headers: ${JSON.stringify(credentialToken ? { [CREDENTIAL_MARKER_HEADER]: `${credentialToken}:identity` } : {})}, credentials: 'include', signal: ctl.signal, redirect: 'error' })
      const identityText = await readText(identityResponse, 1048576)
      ctl.signal.throwIfAborted()
      if (identityResponse.redirected || window.location.href !== page.href) throw identityFailure()
      const identityResult = { status: identityResponse.status, text: identityText }
      if (identityResponse.status !== 200) {
        if (${JSON.stringify(preserveRefusal && reuse)} && identityResponse.status >= 100 && identityResponse.status <= 599) return identityResult
        throw identityFailure()
      }
      const identityPayload = JSON.parse(identityText)
      const identityData = identityPayload && typeof identityPayload === 'object' && !Array.isArray(identityPayload) ? identityPayload.data : undefined
      if (!identityPayload || typeof identityPayload !== 'object' || Array.isArray(identityPayload)) throw identityFailure()
      const codes = [identityPayload.code, identityPayload.error_code, identityPayload.status_code, identityData?.code, identityData?.error_code, identityData?.status_code]
      if (codes.some(code => code !== undefined && code !== 0 && code !== '0')) {
        const refusal = codes.some(code => (typeof code === 'number' && Number.isSafeInteger(code) && code !== 0) || (typeof code === 'string' && /^-?\\d+$/.test(code) && Number.isSafeInteger(Number(code)) && Number(code) !== 0))
        if (${JSON.stringify(preserveRefusal && reuse)} && refusal) return identityResult
        throw identityFailure()
      }
      if (!identityData || typeof identityData !== 'object' || Array.isArray(identityData)) throw identityFailure()
      const rawUserId = identityData.user_id_str ?? identityData.user_id ?? identityData.uid
      const actualUserId = typeof rawUserId === 'string' ? rawUserId : typeof rawUserId === 'number' && Number.isSafeInteger(rawUserId) && rawUserId >= 0 ? String(rawUserId) : undefined
      if (!actualUserId || actualUserId.length > 200 || /[\\u0000-\\u001f\\u007f]/.test(actualUserId)) throw identityFailure()
      if (actualUserId !== ${JSON.stringify(expectedUserId)}) throw identityFailure('BRIDGE_ACCOUNT_MISMATCH')
      verifiedIdentityResult = { status: identityResponse.status, text: identityText }
    } catch (error) {
      if (error && error.bridgeIdentityCode === 'BRIDGE_ACCOUNT_MISMATCH') throw error
      throw identityFailure()
    }
    ctl.signal.throwIfAborted()
    ${credentialToken ? `if (window[${JSON.stringify(`__dshDoubaoCredential_${credentialToken}`)}] !== true) throw identityFailure()` : ''}
` }
}

/** The program that runs inside the client page; the preload hook signs this fetch. */
export function streamPageProgram(url: string, body: string, binding = PUSH_BINDING, session = SESSION_VAR, expectedUserId?: string, timeoutMs: number | null = BRIDGE_STREAM_TIMEOUT_MS, credentialToken?: string): string {
  const identity = pageIdentityGuard(url, expectedUserId, false, credentialToken)
  return `(() => {
  const push = window.${binding}
  const send = (o) => { try { push(JSON.stringify(o)) } catch (e) {} }
  const ctl = new AbortController()
  ${pageResponseReaderProgram()}
  let reader
  let timedOut = false
  const pending = new Map()
  let pendingBytes = 0, sequence = 0, notify
  const wake = () => { const next = notify; notify = undefined; next?.() }
  const cancel = () => { ctl.abort(); wake(); reader?.cancel().catch(() => {}) }
  window.${session} = { cancel, consume: (id) => {
    const bytes = pending.get(id)
    if (bytes === undefined) return
    pending.delete(id); pendingBytes -= bytes; wake()
  } }
  const timer = ${timeoutMs === null ? 'undefined' : `setTimeout(() => { timedOut = true; cancel() }, ${timeoutMs})`}
  ;(async () => {
    try {
      ${identity.program}
      const res = await fetch(${JSON.stringify(url)}, { method: 'POST', headers: ${JSON.stringify({ 'Content-Type': 'application/json', 'agw-js-conv': 'str', ...(credentialToken ? { [CREDENTIAL_MARKER_HEADER]: `${credentialToken}:business` } : {}) })}, body: ${JSON.stringify(body)}, credentials: 'include', signal: ctl.signal, redirect: 'error' })
      send({ t: 'h', s: res.status, c: res.headers.get('content-type') ?? '' })
      if (!res.body) { send({ t: 'e' }); return }
      reader = res.body.getReader()
      const dec = new TextDecoder()
      const encoder = new TextEncoder()
      const sendText = async (text) => {
        for (let at = 0; at < text.length;) {
          let end = Math.min(at + ${BRIDGE_STREAM_CHUNK_CHARACTERS}, text.length)
          // Keep a Unicode pair intact when splitting a large renderer chunk.
          if (end < text.length && text.charCodeAt(end - 1) >= 0xd800 && text.charCodeAt(end - 1) <= 0xdbff && text.charCodeAt(end) >= 0xdc00 && text.charCodeAt(end) <= 0xdfff) end--
          const part = text.slice(at, end), bytes = encoder.encode(part).byteLength
          while (pendingBytes + bytes > ${BRIDGE_STREAM_HIGH_WATER_BYTES} || pending.size >= ${BRIDGE_STREAM_MAX_PENDING_CHUNKS}) {
            ctl.signal.throwIfAborted()
            await new Promise(resolve => { notify = resolve })
          }
          ctl.signal.throwIfAborted()
          const id = ++sequence
          pending.set(id, bytes); pendingBytes += bytes
          send({ t: 'c', n: id, d: part })
          at = end
        }
      }
      for (;;) {
        ctl.signal.throwIfAborted()
        // Do not read another upstream chunk while downstream credit is exhausted.
        while (pendingBytes >= ${BRIDGE_STREAM_HIGH_WATER_BYTES} || pending.size >= ${BRIDGE_STREAM_MAX_PENDING_CHUNKS}) {
          await new Promise(resolve => { notify = resolve })
          ctl.signal.throwIfAborted()
        }
        const { value, done } = await reader.read()
        ctl.signal.throwIfAborted()
        if (done) break
        // Split before decoding to avoid serializing one oversized CDP message.
        for (let at = 0; at < value.byteLength; at += ${BRIDGE_STREAM_CHUNK_CHARACTERS}) await sendText(dec.decode(value.subarray(at, at + ${BRIDGE_STREAM_CHUNK_CHARACTERS}), { stream: true }))
      }
      const tail = dec.decode()
      if (tail) await sendText(tail)
      send({ t: 'e' })
    } catch (e) { send(timedOut ? { t: 'x', c: 'BRIDGE_TIMEOUT' } : e && (e.bridgeIdentityCode === 'BRIDGE_ACCOUNT_MISMATCH' || e.bridgeIdentityCode === 'BRIDGE_IDENTITY_UNCONFIRMED') ? { t: 'x', c: e.bridgeIdentityCode } : { t: 'x', m: String(e) }) }
    finally { reader?.cancel().catch(() => {}); reader?.releaseLock(); clearTimeout(timer); delete window.${session} }
  })()
  return 'ok'
})()`
}

export function jsonPageProgram(url: string, body?: string, session = SESSION_VAR, protocol: BridgeJsonProtocol = 'json', expectedUserId?: string, timeoutMs: number | null = BRIDGE_JSON_TIMEOUT_MS, credentialToken?: string): string {
  // Only the identity read itself can return an upstream refusal to the client
  // classifier. A business request's internal guard must always stop dispatch.
  const identity = pageIdentityGuard(url, expectedUserId, body === undefined, credentialToken)
  let im = false
  if (protocol === 'im') {
    try {
      const target = new URL(url)
      im = target.origin === 'https://www.doubao.com' && target.pathname.startsWith('/im/')
    } catch { /* Invalid URLs retain the ordinary JSON profile. */ }
  }
  const headers: Record<string, string> = im
    ? { 'Content-Type': 'application/json; encoding=utf-8', 'agw-js-conv': 'str' }
    : { 'Content-Type': 'application/json', 'agw-js-conv': 'str' }
  if (credentialToken) headers[CREDENTIAL_MARKER_HEADER] = `${credentialToken}:business`
  const init = body === undefined
    ? `{ method: 'GET', headers: ${JSON.stringify(credentialToken ? { [CREDENTIAL_MARKER_HEADER]: `${credentialToken}:business` } : {})}, credentials: 'include', signal: ctl.signal, redirect: 'error' }`
    : `{ method: 'POST', headers: ${JSON.stringify(headers)}, body: ${JSON.stringify(body)}, credentials: 'include', signal: ctl.signal, redirect: 'error' }`
  return `(async () => {
  const ctl = new AbortController()
  ${pageResponseReaderProgram()}
  window.${session} = { cancel: () => ctl.abort() }
  let timedOut = false
  const timer = ${timeoutMs === null ? 'undefined' : `setTimeout(() => { timedOut = true; ctl.abort() }, ${timeoutMs})`}
  try {
    ${identity.program}
    ${identity.reuse && body === undefined ? 'return verifiedIdentityResult' : ''}
    const res = await fetch(${JSON.stringify(url)}, ${init})
    const text = await readText(res, 8388608)
    return { status: res.status, text }
  } catch (e) { return timedOut ? { status: 0, text: '', timedOut: true } : e && (e.bridgeIdentityCode === 'BRIDGE_ACCOUNT_MISMATCH' || e.bridgeIdentityCode === 'BRIDGE_IDENTITY_UNCONFIRMED') ? { status: 0, text: '', identityError: e.bridgeIdentityCode } : { status: 0, text: String(e) } }
  finally { clearTimeout(timer); delete window.${session} }
})()`
}

interface BridgeStreamOptions { url: string; body: string; port?: number; signal?: AbortSignal; onResponse?: (response: BridgeResponseMetadata) => void; expectedUserId?: string; onDispatch?: () => void }

export function bridgeStream(options: BridgeStreamOptions): AsyncIterableIterator<string> {
  const controller = new AbortController()
  const signal = options.signal ? AbortSignal.any([options.signal, controller.signal]) : controller.signal
  const iterator = streamBridgeRequest({ ...options, signal }, options.signal === undefined)
  // Native async-generator return/throw calls queue behind a pending next().
  // Abort first so an idle page or a blocked credit window can release that next.
  return {
    [Symbol.asyncIterator]() { return this },
    next: () => iterator.next(),
    return: value => { controller.abort(); return iterator.return(value) },
    throw: error => { controller.abort(error); return iterator.throw(error) },
  }
}

async function* streamBridgeRequest({ url, body, port = DEFAULT_BRIDGE_PORT, signal, onResponse, expectedUserId, onDispatch }: BridgeStreamOptions, independentDeadline: boolean): AsyncGenerator<string> {
  if (signal?.aborted) throw signal.reason ?? new Error('aborted')
  const cdp = await connect(port, signal, expectedUserId !== undefined)
  if (!cdp) throw new Error('no doubao client listening')
  const requestId = randomUUID().replaceAll('-', '')
  const binding = `${PUSH_BINDING}_${requestId}`
  const session = `${SESSION_VAR}_${requestId}`
  const queue: Array<{ text: string; sequence: number; bytes: number }> = []
  let queuedBytes = 0
  let nextSequence = 1
  let notify: (() => void) | undefined
  let finished = false
  let failure: Error | undefined
  let responseSeen = false
  let cleanupSent: Promise<void> | undefined
  let credentialGuard: Awaited<ReturnType<typeof guardPageCredentials>> | undefined
  const cleanup = (): Promise<void> => {
    credentialGuard?.seal()
    return cleanupSent ??= cleanupPageRequest(cdp, session, binding)
  }
  const wake = (): void => { const wake = notify; notify = undefined; wake?.() }
  const off = cdp.on(message => {
    if (message.method === '__closed') { credentialGuard?.seal(); finished = true; failure ??= new Error('client page closed'); wake(); return }
    if (finished || message.method !== 'Runtime.bindingCalled') return
    const params = record(message.params)
    if (params?.name !== binding) return
    let payload: Record<string, unknown> | undefined
    try { payload = record(JSON.parse(String(params.payload ?? 'null'))) } catch { return }
    if (payload?.t === 'h' && !responseSeen && typeof payload.s === 'number' && Number.isInteger(payload.s) && payload.s >= 100 && payload.s <= 599 && typeof payload.c === 'string') {
      responseSeen = true
      try { onResponse?.({ status: payload.s, contentType: payload.c }) }
      catch (error) { credentialGuard?.seal(); finished = true; failure = error instanceof Error ? error : new Error('client response handler failed'); wake() }
    }
    else if (payload?.t === 'c' && typeof payload.d === 'string' && payload.d) {
      const bytes = Buffer.byteLength(payload.d, 'utf8')
      const sequence = payload.n
      if (typeof sequence !== 'number' || !Number.isSafeInteger(sequence) || sequence !== nextSequence
        || queue.length >= BRIDGE_STREAM_MAX_PENDING_CHUNKS || bytes > BRIDGE_STREAM_BUFFER_MAX_BYTES - queuedBytes) {
        finished = true; failure = new BridgeBufferOverflowError()
        queue.length = 0; queuedBytes = 0
        // The consumer can be suspended at yield. Release renderer resources now.
        void cleanup().finally(() => cdp.close())
      } else { queue.push({ text: payload.d, sequence, bytes }); queuedBytes += bytes; nextSequence++ }
      wake()
    }
    else if (payload?.t === 'e') { credentialGuard?.seal(); finished = true; wake() }
    else if (payload?.t === 'x') {
      credentialGuard?.seal()
      finished = true
      const code = identityErrorCode(payload.c)
      failure = code ? new BridgeIdentityError(code) : payload.c === 'BRIDGE_TIMEOUT' ? new BridgeTimeoutError() : new Error(String(payload.m ?? 'client request failed'))
      if (failure instanceof BridgeTimeoutError) {
        queue.length = 0; queuedBytes = 0
        void cleanup().finally(() => cdp.close())
      }
      wake()
    }
  })
  const onAbort = (): void => {
    finished = true
    failure = signal?.reason ?? new Error('aborted')
    queue.length = 0
    queuedBytes = 0
    void cleanup()
    wake()
  }
  signal?.addEventListener?.('abort', onAbort, { once: true })
  let watchdog: ReturnType<typeof setTimeout> | undefined
  try {
    if (expectedUserId !== undefined) credentialGuard = await guardPageCredentials(cdp, url, requestId, true, signal, onDispatch)
    await cdp.send('Runtime.enable', {}, signal)
    await cdp.send('Runtime.addBinding', { name: binding }, signal)
    // A supplied signal owns the business deadline; connection and cleanup have
    // their own short limits. Independent bridge calls retain a bounded default.
    const started = await cdp.send('Runtime.evaluate', { expression: streamPageProgram(url, body, binding, session, expectedUserId, independentDeadline ? BRIDGE_STREAM_TIMEOUT_MS : null, credentialGuard ? requestId : undefined), returnByValue: true }, signal)
    if (started.exceptionDetails) throw new Error('client rejected the request program')
    if (independentDeadline) {
      watchdog = setTimeout(() => {
        if (finished) return
        finished = true; failure = new BridgeTimeoutError(); queue.length = 0; queuedBytes = 0
        void cleanup().finally(() => cdp.close())
        wake()
      }, BRIDGE_STREAM_TIMEOUT_MS + 1000)
      watchdog.unref?.()
    }
    for (;;) {
      while (queue.length) {
        const chunk = queue.shift()!
        queuedBytes -= chunk.bytes
        yield chunk.text
        // A yield stays suspended until the consumer requests more. Return credit
        // only then; returning/cancelling the iterator releases the page in finally.
        if (!finished) await cdp.send('Runtime.evaluate', { expression: `window.${session}?.consume?.(${chunk.sequence})`, returnByValue: true }, signal)
      }
      if (finished) break
      await new Promise<void>(resolve => { notify = resolve })
    }
    if (failure) {
      // Preserve a refusal recorded by interception, but do not turn a missing
      // dispatch observation into proof that a disconnected request was blocked.
      credentialGuard?.assertNoFailure()
      throw failure
    }
    credentialGuard?.assertComplete()
  } finally {
    if (watchdog) clearTimeout(watchdog)
    signal?.removeEventListener?.('abort', onAbort)
    off()
    await cleanup()
    await credentialGuard?.close()
    cdp.close()
  }
}

export async function bridgeJson({ url, body, port = DEFAULT_BRIDGE_PORT, signal, protocol, expectedUserId }: { url: string; body?: string; port?: number; signal?: AbortSignal; protocol?: BridgeJsonProtocol; expectedUserId?: string }): Promise<BridgeJsonResult> {
  if (signal?.aborted) throw signal.reason ?? new Error('aborted')
  const cdp = await connect(port, signal, expectedUserId !== undefined)
  if (!cdp) throw new Error('no doubao client listening')
  const session = `${SESSION_VAR}_${randomUUID().replaceAll('-', '')}`
  let cleanupSent: Promise<void> | undefined
  let credentialGuard: Awaited<ReturnType<typeof guardPageCredentials>> | undefined
  const cleanup = (): Promise<void> => {
    credentialGuard?.seal()
    return cleanupSent ??= cleanupPageRequest(cdp, session)
  }
  const onAbort = (): void => { void cleanup() }
  signal?.addEventListener('abort', onAbort, { once: true })
  try {
    if (expectedUserId !== undefined) credentialGuard = await guardPageCredentials(cdp, url, session, !(body === undefined && new URL(url).pathname === PATHS.identity), signal)
    const result = await cdp.send('Runtime.evaluate', { expression: jsonPageProgram(url, body, session, protocol, expectedUserId, signal ? null : BRIDGE_JSON_TIMEOUT_MS, credentialGuard ? session : undefined), awaitPromise: true, returnByValue: true }, signal, signal ? null : BRIDGE_JSON_TIMEOUT_MS + 1000)
    const value = record(record(result.result)?.value)
    if (value?.timedOut === true) throw new BridgeTimeoutError()
    // Prefer the fixed credential mismatch over the renderer's generic fetch error.
    if (value && value.status !== 0) credentialGuard?.assertComplete()
    const code = identityErrorCode(value?.identityError)
    if (code) {
      try { credentialGuard?.assertComplete() } catch (error) { if (error instanceof BridgeIdentityError && error.code === 'BRIDGE_ACCOUNT_MISMATCH') throw error }
      throw new BridgeIdentityError(code)
    }
    credentialGuard?.assertComplete()
    if (!value || typeof value.status !== 'number' || typeof value.text !== 'string') throw new Error('client bridge returned no result')
    return { status: value.status, text: value.text }
  } finally {
    signal?.removeEventListener('abort', onAbort)
    await cleanup()
    await credentialGuard?.close()
    cdp.close()
  }
}

async function switchDesktopAccount(target: DesktopAccountTarget, port: number, signal: AbortSignal): Promise<DesktopAccountSelection> {
  const cdp = await connect(port, signal, 'account-menu')
  if (!cdp) return 'unavailable'
  try {
    // Menu rendering is asynchronous. Only the first step may open it, and
    // only a waiting result may advance to another step on this connection.
    for (let step = 0; step < 16; step++) {
      if (step) await delay(100, undefined, { signal })
      // The account action may immediately destroy its execution context.
      // Do not click again if the renderer goes away before returning a result.
      const result = await cdp.send('Runtime.evaluate', {
        expression: accountMenuProgram(target, step === 0), returnByValue: true, userGesture: true,
      }, signal, 2000).catch(() => undefined)
      signal.throwIfAborted()
      if (!result) return 'uncertain'
      const status = record(result.result)?.value
      if (status === 'selected' || status === 'not-found' || status === 'ambiguous') return status
      if (status !== 'waiting') return 'unavailable'
    }
    return 'unavailable'
  } finally { cdp.close() }
}

export const liveBridge: BridgeTransport = {
  available: bridgeAvailable,
  ensure: ensureBridge,
  switchAccount: switchDesktopAccount,
  stream: (url, body, port, signal, onResponse, expectedUserId, onDispatch) => bridgeStream({ url, body, port, signal, onResponse, expectedUserId, onDispatch }),
  json: (url, body, port, signal, protocol, expectedUserId) => bridgeJson({ url, body, port, signal, protocol, expectedUserId }),
}
