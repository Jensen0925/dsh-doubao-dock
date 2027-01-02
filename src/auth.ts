/** Independent browser sign-in. This module never reads an existing browser/app profile. */
import { spawn, execFile, type ChildProcess } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join, win32 } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { parseUserId } from './identity.js'
import { InputError } from './validation.js'
import { readBoundedResponse } from './response.js'
import type { DoubaoSessionSecret, SessionIdentity } from './types.js'

export const DOUBAO_LOGIN_URL = 'https://www.doubao.com/chat/'
export const DOUBAO_ACCOUNT_URL = 'https://www.doubao.com/passport/account/info/v2/?aid=497858&device_platform=web'
export type LoginState = 'idle' | 'starting' | 'waiting' | 'success' | 'cancelled' | 'error'
export interface LoginStatus { state: LoginState; message: string; startedAt?: string; expiresAt?: string; accountName?: string; verification?: boolean; awaitingConfirmation?: boolean }
export interface BrowserVerificationOptions { initialSession: DoubaoSessionSecret; expectedUserId: string }
export type DoubaoIdentity = SessionIdentity
export class AuthError extends Error {
  constructor(message: string, readonly code: string, readonly status = 400) { super(message); this.name = 'AuthError' }
}
interface BrowserSnapshot { cookie: string; userAgent: string; referer?: string; secChUa?: string; query?: Record<string, string>; capturedAt: string }
export interface LoginBrowser {
  snapshot(signal: AbortSignal): Promise<BrowserSnapshot | undefined>
  /** Verify using the owned official page, so its SDK supplies request signatures. */
  verifySession?(signal: AbortSignal): Promise<DoubaoIdentity>
  close(): Promise<void>
  progress?(): string
}
export interface LoginBrowserLaunchOptions {
  directory: string
  signal: AbortSignal
  /** Restored only into the temporary profile created by this launch. */
  initialSession?: DoubaoSessionSecret
  headless?: boolean
}
export interface BrowserLoginOptions {
  directory: string
  onSession: (secret: DoubaoSessionSecret, identity: DoubaoIdentity) => void | Promise<void>
  timeoutMs?: number
  pollIntervalMs?: number
  /** @internal Explicit transport injection for offline tests; production uses the official page. */
  fetch?: typeof fetch
  launch?: (options: LoginBrowserLaunchOptions) => Promise<LoginBrowser>
}
const ACTIVE = new Set<LoginState>(['starting', 'waiting'])
const RETRYABLE_VERIFICATION = new Set(['SESSION_EXPIRED', 'NETWORK', 'TIMEOUT', 'BROWSER_TIMEOUT', 'RATE_LIMITED', 'UPSTREAM_ERROR', 'INVALID_RESPONSE'])
const IDENTITY_REQUEST_TIMEOUT_MS = 10_000
const MAX_IDENTITY_RESPONSE_BYTES = 1_048_576

const VOLATILE_QUERY = new Set(['mstoken', 'ms_token', 'a_bogus', 'x-bogus', '_signature', 'web_tab_id', 'local_conversation_id', 'conversation_id', 'request_id'])

/** Only stable identity fields survive; signatures, tokens and arbitrary query values do not. */
export function sanitizeIdentityQuery(value: Record<string, unknown> | URLSearchParams): Record<string, string> {
  const entries = value instanceof URLSearchParams ? [...value.entries()] : Object.entries(value)
  const query = Object.fromEntries(entries.filter(([key, v]) => /^[a-zA-Z0-9_-]{1,80}$/.test(key) && !VOLATILE_QUERY.has(key.toLowerCase()) && !/(?:token|secret|password|cookie|authorization|api[_-]?key|sessionid)/i.test(key) && typeof v === 'string' && v.trim().length > 0 && v.length <= 1024 && !/[\u0000-\u001f\u007f]/.test(v)).map(([key, v]) => [key, (v as string).trim()])) as Record<string, string>
  const required = Object.entries(query).filter(([key]) => key === 'aid' || key === 'device_id')
  const optional = Object.entries(query).filter(([key]) => key !== 'aid' && key !== 'device_id')
  return Object.fromEntries([...required, ...optional].slice(0, 80))
}

/** Accept a Cookie header, never cURL text or another site's stored cookie database. */
export function parseCookieHeader(raw: unknown): string {
  if (typeof raw !== 'string' || raw.length > 32_768 || /[\r\n\u0000-\u001f\u007f]/.test(raw)) throw new AuthError('Cookie 格式无效或超过 32 KiB，请粘贴完整的 Cookie 请求头值。', 'INVALID_COOKIE')
  const source = raw.trim().replace(/^cookie\s*:\s*/i, '')
  const pairs = new Map<string, string>()
  for (const part of source.split(';')) {
    if (!part.trim()) continue
    const at = part.indexOf('=')
    const name = part.slice(0, at).trim(), value = part.slice(at + 1).trim()
    if (at <= 0 || !/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(name) || (name === 'sessionid' && !value) || /[;\s]/.test(value)) throw new AuthError('Cookie 格式无效，请复制请求头中的 name=value 内容。', 'INVALID_COOKIE')
    pairs.set(name, value)
  }
  if (!pairs.has('sessionid')) throw new AuthError('Cookie 缺少 sessionid，请重新登录豆包并复制完整的 Cookie 请求头值。', 'INVALID_COOKIE')
  return [...pairs].map(([name, value]) => `${name}=${value}`).join('; ')
}

function sessionSecret(raw: BrowserSnapshot): DoubaoSessionSecret {
  const cookie = parseCookieHeader(raw.cookie)
  if (typeof raw.userAgent !== 'string' || !raw.userAgent.trim() || raw.userAgent.length > 1024 || /[\r\n\u0000]/.test(raw.userAgent)) throw new AuthError('请同时提供同一浏览器的 User-Agent，或使用浏览器登录。', 'INVALID_IDENTITY')
  let referer = DOUBAO_LOGIN_URL
  if (raw.referer) {
    try { const url = new URL(raw.referer); if (url.origin !== 'https://www.doubao.com' || url.username || url.password) throw new Error(); url.hash = ''; referer = url.href }
    catch { throw new AuthError('Referer 必须是 https://www.doubao.com 下的页面地址。', 'INVALID_IDENTITY') }
  }
  const query = sanitizeIdentityQuery(raw.query ?? {})
  if (!query.aid || !query.device_id) throw new AuthError('缺少同次登录浏览器的 aid 或 device_id。请使用浏览器登录，并在该窗口的工作模式发送一条自选消息以采集身份。', 'IDENTITY_REQUIRED')
  const secChUa = typeof raw.secChUa === 'string' && raw.secChUa.length <= 1024 && !/[\r\n\u0000]/.test(raw.secChUa) ? raw.secChUa : undefined
  return { cookie, userAgent: raw.userAgent.trim(), referer, ...(secChUa ? { secChUa } : {}), ...(Object.keys(query).length ? { query } : {}), capturedAt: new Date().toISOString() }
}

/** A successful JSON account response, rather than the presence of a cookie, proves sign-in. */
export async function verifySession(secret: DoubaoSessionSecret, options: { fetch?: typeof fetch; signal?: AbortSignal } = {}): Promise<DoubaoIdentity> {
  if (!options.fetch) throw new AuthError('账号核验需要本次独立官方页面，请重新使用浏览器登录。', 'BROWSER_VERIFICATION_REQUIRED', 409)
  const signal = AbortSignal.any([AbortSignal.timeout(IDENTITY_REQUEST_TIMEOUT_MS), ...(options.signal ? [options.signal] : [])])
  let response: Response
  try {
    response = await options.fetch(DOUBAO_ACCOUNT_URL, {
      headers: { cookie: secret.cookie, 'user-agent': secret.userAgent, referer: DOUBAO_LOGIN_URL, accept: 'application/json', ...(secret.secChUa ? { 'sec-ch-ua': secret.secChUa } : {}) },
      signal, redirect: 'error',
    })
  } catch {
    if (signal.aborted) throw new AuthError('登录验证已取消或超时，请重试。', options.signal?.aborted ? 'ABORTED' : 'TIMEOUT', 504)
    throw new AuthError('无法验证豆包登录状态，请检查网络后重试。', 'NETWORK', 502)
  }
  if (!response.ok) void response.body?.cancel().catch(() => {})
  if (response.status === 401 || response.status === 403) throw new AuthError('豆包未接受当前登录会话，请重新登录并完成页面验证。', 'SESSION_EXPIRED', 401)
  if (response.status === 429) throw new AuthError('豆包暂时限制了验证请求，请稍后重试。', 'RATE_LIMITED', 429)
  if (!response.ok) throw new AuthError('豆包账号服务暂时不可用，请稍后重试。', 'UPSTREAM_ERROR', 502)
  let payload: Record<string, unknown>
  try {
    const text = await readBoundedResponse(response, MAX_IDENTITY_RESPONSE_BYTES, signal)
    payload = JSON.parse(text) as Record<string, unknown>
  } catch {
    if (signal.aborted) throw new AuthError('登录验证已取消或超时，请重试。', options.signal?.aborted ? 'ABORTED' : 'TIMEOUT', 504)
    throw new AuthError('豆包账号服务返回了无法识别的结果，请稍后重试；若持续失败，可能需要更新插件。', 'INVALID_RESPONSE', 502)
  }
  const data = payload?.data as Record<string, unknown> | undefined
  if (!data || typeof data !== 'object' || Array.isArray(data) || typeof data.name !== 'string' || !data.name.trim() || (data.error_code !== undefined && Number(data.error_code) !== 0)) throw new AuthError('豆包登录未完成或已失效，请在浏览器中重新登录。', 'SESSION_EXPIRED', 401)
  const userId = parseUserId(data.user_id_str ?? data.user_id ?? data.uid)
  const avatar = data.avatar_url ?? data.avatar
  return { nickname: data.name.slice(0, 100), ...(userId ? { userId } : {}), ...(typeof avatar === 'string' && /^https:\/\//.test(avatar) ? { avatarUrl: avatar.slice(0, 2048) } : {}) }
}

async function abortableIdentity<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const abort = (): void => { signal.removeEventListener('abort', abort); reject(signal.reason) }
    signal.addEventListener('abort', abort, { once: true })
    operation.then(value => { signal.removeEventListener('abort', abort); resolve(value) }, error => { signal.removeEventListener('abort', abort); reject(error) })
    if (signal.aborted) abort()
  })
}

/** Verify an imported secret in its own official page, never through another account's desktop signer. */
export async function verifySessionInBrowser(secret: DoubaoSessionSecret, options: { directory: string; signal?: AbortSignal; timeoutMs?: number; launch?: (options: LoginBrowserLaunchOptions) => Promise<LoginBrowser> }): Promise<DoubaoIdentity> {
  const signal = AbortSignal.any([AbortSignal.timeout(options.timeoutMs ?? 30_000), ...(options.signal ? [options.signal] : [])])
  let browser: LoginBrowser | undefined
  const cookie = parseCookieHeader(secret.cookie)
  try {
    signal.throwIfAborted()
    const launching = (options.launch ?? launchLoginBrowser)({ directory: options.directory, signal, initialSession: { ...secret, cookie }, headless: true })
    try { browser = await abortableIdentity(launching, signal) }
    catch (error) { void launching.then(late => late.close()).catch(() => {}); throw error }
    signal.throwIfAborted()
    if (!browser.verifySession) throw new AuthError('独立浏览器不支持页面账号核验，已停止导入。', 'BROWSER_VERIFICATION_REQUIRED', 409)
    const identity = await abortableIdentity(browser.verifySession(signal), signal)
    signal.throwIfAborted()
    return identity
  } catch (error) {
    if (signal.aborted) throw new AuthError('账号页面核验已取消或超时，未保存会话。', options.signal?.aborted ? 'ABORTED' : 'TIMEOUT', 504)
    if (error instanceof AuthError) throw error
    throw new AuthError('无法通过独立官方页面核验账号，请重新浏览器登录。', 'BROWSER_PROTOCOL', 502)
  } finally { await browser?.close() }
}

/** Only bounded identity fields cross CDP; no response text or private error details leave the page. */
export function loginIdentityPageProgram(): string {
  return `(async()=>{
    if(location.origin!=='https://www.doubao.com')return {wrongOrigin:true};
    const controller=new AbortController(),timer=setTimeout(()=>controller.abort(),${IDENTITY_REQUEST_TIMEOUT_MS});
    let reader;
    try{
      const response=await fetch(${JSON.stringify(DOUBAO_ACCOUNT_URL)},{credentials:'include',redirect:'error',signal:controller.signal});
      if(!response.body)return {httpStatus:response.status};
      reader=response.body.getReader();const decoder=new TextDecoder(),parts=[];let size=0;
      for(;;){const {value,done}=await reader.read();if(done)break;size+=value.byteLength;if(size>${MAX_IDENTITY_RESPONSE_BYTES})return {invalid:true,httpStatus:response.status};parts.push(decoder.decode(value,{stream:true}))}
      parts.push(decoder.decode());let payload;try{payload=JSON.parse(parts.join(''))}catch{return {invalid:true,httpStatus:response.status}}
      const data=payload&&typeof payload==='object'&&!Array.isArray(payload)?payload.data:undefined;
      const safeId=value=>typeof value==='string'?value.slice(0,201):typeof value==='number'&&Number.isSafeInteger(value)?value:undefined;
      const code=Number(payload?.code??payload?.error_code??0),accountCode=Number(data?.error_code??0);
      return {httpStatus:response.status,code:Number.isSafeInteger(code)?code:-1,accountCode:Number.isSafeInteger(accountCode)?accountCode:-1,
        nickname:typeof data?.name==='string'?data.name.slice(0,100):undefined,userId:safeId(data?.user_id_str??data?.user_id??data?.uid),
        avatarUrl:typeof (data?.avatar_url??data?.avatar)==='string'?(data.avatar_url??data.avatar).slice(0,2048):undefined};
    }catch{return controller.signal.aborted?{timedOut:true}:{networkError:true}}
    finally{clearTimeout(timer);if(reader){void reader.cancel().catch(()=>{});reader.releaseLock()}}
  })()`
}

function pageIdentity(value: unknown): DoubaoIdentity {
  const result = value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
  if (result?.wrongOrigin) throw new AuthError('账号核验页面已离开豆包官方来源，已停止请求。', 'BROWSER_PAGE_CHANGED', 409)
  if (result?.timedOut) throw new AuthError('账号页面核验超时，请检查网络后重试。', 'TIMEOUT', 504)
  if (result?.networkError) throw new AuthError('账号页面核验连接失败，请检查网络后重试。', 'NETWORK', 502)
  const httpStatus = result?.httpStatus, code = result?.code
  if (code === 710022004 || result?.accountCode === 710022004) throw new AuthError('豆包未接受账号页面的安全校验，请在官方页面核对状态；出现验证时手动完成。', 'RISK_CONTROL', 429)
  if (httpStatus === 401 || httpStatus === 403 || code === 710012001 || (typeof result?.accountCode === 'number' && result.accountCode !== 0)) throw new AuthError('豆包登录未完成或已失效，请在浏览器中重新登录。', 'SESSION_EXPIRED', 401)
  if (httpStatus === 429) throw new AuthError('豆包暂时限制了账号页面核验，请稍后重试。', 'RATE_LIMITED', 429)
  if (typeof httpStatus === 'number' && httpStatus >= 500) throw new AuthError('豆包账号服务暂时不可用，请稍后重试。', 'UPSTREAM_ERROR', 502)
  if (!result || result.invalid || httpStatus !== 200 || (code !== 0 && code !== 200)) throw new AuthError('官方页面未返回有效账号信息，请重新登录。', 'INVALID_RESPONSE', 502)
  const userId = parseUserId(result.userId)
  if (!userId || typeof result.nickname !== 'string' || !result.nickname.trim()) throw new AuthError('官方页面尚未确认稳定账号身份，请重新登录。', 'IDENTITY_UNCONFIRMED', 409)
  const avatar = result.avatarUrl
  return { userId, nickname: result.nickname.slice(0, 100), ...(typeof avatar === 'string' && /^https:\/\//.test(avatar) ? { avatarUrl: avatar.slice(0, 2048) } : {}) }
}

/** Start is user-triggered; public state contains no credential or browser-debug address. */
export class BrowserLoginManager {
  private current: LoginStatus = { state: 'idle', message: '尚未开始登录' }
  private controller?: AbortController
  private browser?: LoginBrowser
  private generation = 0
  private readonly timeoutMs: number
  private readonly pollMs: number
  constructor(private readonly options: BrowserLoginOptions) {
    this.timeoutMs = Math.max(1000, Math.min(options.timeoutMs ?? 300_000, 600_000))
    this.pollMs = Math.max(10, options.pollIntervalMs ?? 1500)
  }
  status(): LoginStatus { return { ...this.current } }
  start(): LoginStatus {
    if (ACTIVE.has(this.current.state)) return this.status()
    return this.begin()
  }
  startVerification(options: BrowserVerificationOptions): LoginStatus {
    if (ACTIVE.has(this.current.state)) throw new AuthError('请先完成或取消当前登录。', 'LOGIN_BUSY', 409)
    if (!options.expectedUserId || options.expectedUserId.length > 200 || /[\u0000-\u001f]/.test(options.expectedUserId)) throw new AuthError('所选账号缺少已验证身份，请重新登录。', 'IDENTITY_UNCONFIRMED', 409)
    return this.begin(structuredClone(options))
  }
  confirmVerification(): LoginStatus {
    if (this.current.state !== 'waiting' || !this.current.verification || !this.current.awaitingConfirmation) throw new AuthError('请先打开所选账号的官方验证页面，并等待页面就绪。', 'VERIFICATION_NOT_READY', 409)
    this.current = { ...this.current, awaitingConfirmation: false, message: '正在重新核验所选账号并保存会话…' }
    return this.status()
  }
  private begin(verification?: BrowserVerificationOptions): LoginStatus {
    const generation = ++this.generation
    const controller = new AbortController()
    this.controller = controller
    const startedAt = new Date().toISOString()
    this.current = { state: 'starting', startedAt, expiresAt: new Date(Date.now() + this.timeoutMs).toISOString(), message: verification ? '正在打开所选账号的独立官方验证页面…' : '正在打开独立登录浏览器…', ...(verification ? { verification: true, awaitingConfirmation: false } : {}) }
    void this.run(generation, controller, verification).catch(() => { /* run owns sanitized public error reporting. */ })
    return this.status()
  }
  async cancel(): Promise<LoginStatus> {
    ++this.generation
    this.controller?.abort()
    this.controller = undefined
    const browser = this.browser
    this.browser = undefined
    if (ACTIVE.has(this.current.state)) this.current = { state: 'cancelled', message: this.current.verification ? '已取消重新验证，账号原有暂停仍然保留。' : '已取消登录，未保存未完成的会话。', ...(this.current.verification ? { verification: true } : {}) }
    await browser?.close().catch(() => {})
    return this.status()
  }
  async importCookie(cookie: string, identity: { userAgent: string; referer?: string; secChUa?: string; query?: Record<string, string> }): Promise<LoginStatus> {
    if (ACTIVE.has(this.current.state)) throw new AuthError('请先完成或取消当前登录。', 'LOGIN_BUSY', 409)
    const secret = sessionSecret({ cookie, ...identity, capturedAt: new Date().toISOString() })
    const generation = ++this.generation
    const controller = new AbortController()
    this.controller = controller
    this.current = { state: 'waiting', message: '正在验证手动导入的豆包会话…', startedAt: new Date().toISOString() }
    try {
      const account = this.options.fetch
        ? await verifySession(secret, { fetch: this.options.fetch, signal: controller.signal })
        : await verifySessionInBrowser(secret, { directory: this.options.directory, signal: controller.signal, launch: this.options.launch })
      controller.signal.throwIfAborted()
      if (generation !== this.generation) return this.status()
      await this.options.onSession(secret, account)
      if (generation === this.generation) this.current = { state: 'success', message: '豆包账号已连接。', accountName: account.nickname }
    } catch (error) {
      if (generation === this.generation) this.current = { state: 'error', message: safeMessage(error) }
      throw error instanceof AuthError ? error : new AuthError('无法保存豆包会话，请检查本机配置目录后重试。', 'SAVE_FAILED', 500)
    } finally { if (generation === this.generation) this.controller = undefined }
    return this.status()
  }
  private async run(generation: number, controller: AbortController, verification?: BrowserVerificationOptions): Promise<void> {
    let browser: LoginBrowser | undefined
    let savingVerifiedSession = false
    const timed = AbortSignal.timeout(this.timeoutMs)
    const signal = AbortSignal.any([controller.signal, timed])
    try {
      const launching = (this.options.launch ?? launchLoginBrowser)({ directory: this.options.directory, signal, ...(verification ? { initialSession: verification.initialSession } : {}) })
      try { browser = await abortableIdentity(launching, signal) }
      catch (error) { void launching.then(late => late.close()).catch(() => {}); throw error }
      signal.throwIfAborted()
      if (generation !== this.generation) return
      this.browser = browser
      // The launcher attaches and navigates lazily on its first snapshot. Open
      // the official page before exposing the manual confirmation action.
      if (verification) await abortableIdentity(browser.snapshot(signal), signal)
      signal.throwIfAborted()
      if (generation !== this.generation) return
      this.current = { ...this.current, state: 'waiting', message: verification ? '官方验证页面已打开，账号仍保持暂停。' : '请在弹出的浏览器中扫码或使用手机号登录豆包。', ...(verification ? { awaitingConfirmation: true } : {}) }
      let lastAttemptedCookie: string | undefined
      let retryAt = 0, rateLimitedUntil = 0, verificationFailures = 0
      while (!signal.aborted) {
        if (verification && this.current.awaitingConfirmation) { await delay(this.pollMs, undefined, { signal }); continue }
        const snapshot = await browser.snapshot(signal)
        signal.throwIfAborted()
        if (generation !== this.generation) return
        if (!snapshot) this.current = { ...this.current, state: 'waiting', message: browser.progress?.() ?? '尚未检测到完整登录会话，请在该页面完成登录及请求身份采集后再确认。', ...(verification ? { awaitingConfirmation: true } : {}) }
        if (snapshot && Date.now() >= rateLimitedUntil && (snapshot.cookie !== lastAttemptedCookie || Date.now() >= retryAt)) {
          if (snapshot.cookie !== lastAttemptedCookie) verificationFailures = 0
          lastAttemptedCookie = snapshot.cookie
          let account: DoubaoIdentity
          let secret = sessionSecret(snapshot)
          this.current = { ...this.current, state: 'waiting', message: '已检测到会话，正在验证账号…' }
          try {
            if (this.options.fetch) account = await verifySession(secret, { fetch: this.options.fetch, signal })
            else {
              if (!browser.verifySession) throw new AuthError('独立登录浏览器不支持页面核验，请更新插件后重试。', 'BROWSER_VERIFICATION_REQUIRED', 409)
              account = await abortableIdentity(browser.verifySession(signal), signal)
              const confirmed = await abortableIdentity(browser.snapshot(signal), signal)
              const loginCookies = (cookie: string): string => parseCookieHeader(cookie).split(';').map(pair => pair.trim()).filter(pair => /^(?:sessionid(?:_ss)?|sid_guard|sid_tt|uid_tt(?:_ss)?)=/.test(pair)).sort().join(';')
              // A login can change while the official page verifies. Never save
              // an earlier Cookie under the later page account's identity.
              if (!confirmed || loginCookies(confirmed.cookie) !== loginCookies(secret.cookie)) {
                if (verification) throw new AuthError('核验期间页面登录会话已变化，请确认原账号仍已登录后再次确认。', 'VERIFICATION_SESSION_CHANGED', 409)
                continue
              }
              secret = sessionSecret(confirmed)
            }
            if (verification && account.userId !== verification.expectedUserId) throw new AuthError('验证页面与所选账号不一致，请在该页面登录原账号后再次确认。原有暂停仍然保留。', 'VERIFICATION_ACCOUNT_MISMATCH', 409)
          }
          catch (error) {
            signal.throwIfAborted()
            if (generation !== this.generation) return
            if (verification && error instanceof AuthError && !['BROWSER_CLOSED', 'BROWSER_PAGE_CHANGED'].includes(error.code)) {
              this.current = { ...this.current, state: 'waiting', awaitingConfirmation: true, message: `${safeMessage(error)} 请处理后再次点击「已完成核对，重新验证」；原有暂停仍然保留。` }
              continue
            }
            if (error instanceof AuthError && RETRYABLE_VERIFICATION.has(error.code)) {
              verificationFailures++
              const retryMs = error.code === 'RATE_LIMITED' ? 30_000 : Math.min(30_000, 5000 * 2 ** Math.min(verificationFailures - 1, 3))
              retryAt = Date.now() + retryMs
              if (error.code === 'RATE_LIMITED') rateLimitedUntil = retryAt
              this.current = { ...this.current, state: 'waiting', message: error.code === 'SESSION_EXPIRED'
                ? '登录尚未完成，请在浏览器中继续完成验证；插件会自动重新检查。'
                : error.code === 'RATE_LIMITED' ? '豆包暂时限制了验证请求，30 秒后自动重试，请保留登录窗口。'
                : '账号验证暂时失败，插件会自动重试，请保留登录窗口并检查网络。' }
              await delay(this.pollMs, undefined, { signal }); continue
            }
            throw error
          }
          signal.throwIfAborted()
          if (generation !== this.generation) return
          savingVerifiedSession = true
          if (!await this.saveVerifiedSession(secret, account, generation, signal)) return
          if (generation === this.generation) this.current = { state: 'success', message: verification ? '账号已重新验证并保存，本地暂停已解除；仍在冷却时请稍后手动重试。' : '豆包账号已连接，可返回设置查看账号。', accountName: account.nickname, ...(verification ? { verification: true } : {}) }
          return
        }
        await delay(this.pollMs, undefined, { signal })
      }
      signal.throwIfAborted()
    } catch (error) {
      if (generation === this.generation) this.current = { state: controller.signal.aborted ? 'cancelled' : 'error', message: timed.aborted ? savingVerifiedSession ? '豆包账号已验证，但保存本机会话超时。请检查本机配置目录的写入权限和磁盘空间后重试。' : '等待登录超时，请重新发起登录。' : safeMessage(error), ...(verification ? { verification: true } : {}) }
    } finally {
      await browser?.close().catch(() => {})
      if (generation === this.generation) { this.browser = undefined; this.controller = undefined }
    }
  }
  private async saveVerifiedSession(secret: DoubaoSessionSecret, account: DoubaoIdentity, generation: number, signal: AbortSignal): Promise<boolean> {
    let failures = 0, retryAt = 0
    while (!signal.aborted && generation === this.generation) {
      if (Date.now() < retryAt) { await delay(this.pollMs, undefined, { signal }); continue }
      this.current = { ...this.current, state: 'waiting', message: '豆包账号已验证，正在保存本机会话…' }
      let abort = () => {}
      try {
        // A stalled writer must not outlive this attempt's cancellation or deadline.
        await new Promise<void>((resolve, reject) => {
          abort = () => reject(signal.reason)
          signal.addEventListener('abort', abort, { once: true })
          if (signal.aborted) { abort(); return }
          Promise.resolve().then(() => {
            signal.throwIfAborted()
            if (generation !== this.generation) return
            return this.options.onSession(secret, account)
          }).then(resolve, reject)
        })
        signal.throwIfAborted()
        return generation === this.generation
      } catch (error) {
        signal.throwIfAborted()
        if (generation !== this.generation) return false
        if (error instanceof AuthError && ['ACCOUNT_CHANGED', 'VERIFICATION_ACCOUNT_MISMATCH'].includes(error.code)) throw error
        const retryMs = Math.min(30_000, 5000 * 2 ** Math.min(failures++, 3))
        retryAt = Date.now() + retryMs
        this.current = { ...this.current, state: 'waiting', message: `${this.saveFailureMessage(error)}${retryMs / 1000} 秒后自动重试，请保留登录窗口，无需重新扫码。` }
      } finally { signal.removeEventListener('abort', abort) }
    }
    signal.throwIfAborted()
    return false
  }
  private saveFailureMessage(error: unknown): string {
    let reason = '本机配置暂时无法写入，请检查目录写入权限和磁盘空间'
    if (error instanceof InputError) {
      reason = error.message === '最多保存 50 个账号' ? '已达到 50 个账号上限，请先移除不需要的账号'
        : error.message.startsWith('本机账号配置超过 4 MB 上限') ? '本机账号配置已超过容量上限，请减少账号或请求身份参数'
        : /^(?:请求身份参数|请求参数名称)/.test(error.message) ? '工作请求身份参数未通过本机校验，请更新插件后重试'
        : '会话数据未通过本机校验，请更新插件后重试'
    } else {
      const code = (error as NodeJS.ErrnoException | null)?.code
      if (code === 'EACCES' || code === 'EPERM') reason = '本机配置目录缺少写入权限，请检查目录权限'
      else if (code === 'ENOSPC') reason = '本机磁盘空间不足，请释放空间'
      else if (code === 'EROFS') reason = '本机配置目录位于只读磁盘，请改用可写目录'
    }
    return `豆包账号已验证，但尚未保存本机会话：${reason}。`
  }
}
function safeMessage(error: unknown): string { return error instanceof AuthError ? error.message : '登录过程未完成，请关闭登录窗口后重试。' }

export function browserCandidates(platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env, home = homedir()): string[] {
  const explicit = env.DOUBAO_BROWSER_PATH && (platform === 'win32' ? win32.isAbsolute(env.DOUBAO_BROWSER_PATH) : isAbsolute(env.DOUBAO_BROWSER_PATH)) ? [env.DOUBAO_BROWSER_PATH] : []
  if (platform === 'darwin') {
    // Keep the existing Chrome, Edge and Chromium precedence before new fallbacks.
    const fallbackBundles = [
      ['Google Chrome Beta.app', 'Google Chrome Beta'],
      ['Google Chrome Canary.app', 'Google Chrome Canary'],
      ['Microsoft Edge Beta.app', 'Microsoft Edge Beta'],
      ['Arc.app', 'Arc'],
      ['Brave Browser.app', 'Brave Browser'],
    ] as const
    return [
      ...explicit,
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      join(home, 'Applications/Google Chrome.app/Contents/MacOS/Google Chrome'),
      join(home, 'Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge'),
      // Chromium is the same engine and speaks the same CDP surface this plugin
      // drives, so it is a valid fallback where Chrome and Edge are absent.
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
      join(home, 'Applications/Chromium.app/Contents/MacOS/Chromium'),
      ...fallbackBundles.flatMap(([app, binary]) => [
        `/Applications/${app}/Contents/MacOS/${binary}`,
        join(home, 'Applications', app, 'Contents', 'MacOS', binary),
      ]),
    ]
  }
  if (platform === 'win32') {
    const roots = [env.LOCALAPPDATA, env.ProgramFiles, env['ProgramFiles(x86)'], env.ProgramW6432, 'C:\\Program Files', 'C:\\Program Files (x86)'].filter((v): v is string => Boolean(v))
    return [...new Set([...explicit, ...roots.flatMap(root => [win32.join(root, 'Google/Chrome/Application/chrome.exe'), win32.join(root, 'Microsoft/Edge/Application/msedge.exe')])])]
  }
  // Linux: distro packages, then Snap and Flatpak exports. A Flatpak install
  // has no /usr/bin entry at all, so a bare system-path scan reported
  // 「未找到 Chrome 或 Edge」 on a machine that plainly had one.
  return [...new Set([...explicit,
    '/usr/bin/google-chrome', '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium', '/usr/bin/chromium-browser', '/opt/google/chrome/chrome',
    '/usr/bin/google-chrome-beta', '/usr/bin/google-chrome-unstable',
    '/usr/bin/microsoft-edge', '/usr/bin/microsoft-edge-stable', '/usr/bin/microsoft-edge-beta', '/usr/bin/microsoft-edge-dev', '/usr/bin/msedge',
    '/usr/bin/brave-browser', '/usr/bin/brave-browser-stable', '/usr/bin/opera', '/usr/bin/vivaldi',
    '/var/lib/flatpak/app/com.google.Chrome/current/active/export/bin/com.google.Chrome',
    '/var/lib/flatpak/app/com.microsoft.Edge/current/active/export/bin/com.microsoft.Edge',
    '/var/lib/flatpak/app/org.chromium.Chromium/current/active/export/bin/org.chromium.Chromium',
    '/snap/bin/chromium', '/snap/bin/google-chrome',
  ])]
}

interface CdpFrame { id?: number; result?: Record<string, unknown>; error?: unknown; method?: string; sessionId?: string; params?: Record<string, unknown> }
export class CdpConnection {
  private next = 0
  private pending = new Map<number, { resolve: (value: Record<string, unknown>) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> }>()
  readonly socket: WebSocket
  onEvent?: (frame: CdpFrame) => void
  private constructor(url: string) {
    this.socket = new WebSocket(url)
    this.socket.addEventListener('message', event => {
      if (typeof event.data !== 'string') return
      let frame: CdpFrame
      try { frame = JSON.parse(event.data) as CdpFrame } catch { return }
      if (frame.id !== undefined) {
        const request = this.pending.get(frame.id)
        if (!request) return
        this.pending.delete(frame.id); clearTimeout(request.timer)
        if (frame.error) request.reject(new AuthError('无法读取独立登录浏览器的状态。', 'BROWSER_PROTOCOL', 502))
        else request.resolve(frame.result ?? {})
      } else { this.onEvent?.(frame) }
    })
    this.socket.addEventListener('close', () => this.rejectPending())
    this.socket.addEventListener('error', () => this.rejectPending())
  }
  static async connect(url: string, signal: AbortSignal): Promise<CdpConnection> {
    const connection = new CdpConnection(url)
    await new Promise<void>((resolve, reject) => {
      const abort = () => { cleanup(); connection.close(); reject(new AuthError('登录已取消。', 'ABORTED')) }
      const timer = setTimeout(() => { cleanup(); connection.close(); reject(new AuthError('独立登录浏览器连接超时。', 'BROWSER_TIMEOUT', 504)) }, 10_000)
      const cleanup = () => { clearTimeout(timer); signal.removeEventListener('abort', abort) }
      connection.socket.addEventListener('open', () => { cleanup(); resolve() }, { once: true })
      connection.socket.addEventListener('error', () => { cleanup(); reject(new AuthError('无法连接独立登录浏览器。', 'BROWSER_PROTOCOL', 502)) }, { once: true })
      signal.addEventListener('abort', abort, { once: true })
      if (signal.aborted) abort()
    })
    return connection
  }
  call(method: string, params: Record<string, unknown> = {}, sessionId?: string, timeoutMs = 5000): Promise<Record<string, unknown>> {
    return new Promise((resolve, reject) => {
      const id = ++this.next
      const timer = setTimeout(() => { this.pending.delete(id); reject(new AuthError('读取登录浏览器超时。', 'BROWSER_TIMEOUT', 504)) }, timeoutMs)
      this.pending.set(id, { resolve, reject, timer })
      try { this.socket.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) })) }
      catch { this.pending.delete(id); clearTimeout(timer); reject(new AuthError('登录浏览器已经关闭。', 'BROWSER_CLOSED')) }
    })
  }
  close(): void { this.rejectPending(); try { this.socket.close() } catch { /* socket already closed */ } }
  private rejectPending(): void {
    for (const request of this.pending.values()) { clearTimeout(request.timer); request.reject(new AuthError('独立登录浏览器已经关闭。', 'BROWSER_CLOSED')) }
    this.pending.clear()
  }
}

/** Native launcher is called only by an explicit login action, never at module load. */
export async function launchLoginBrowser(options: LoginBrowserLaunchOptions): Promise<LoginBrowser> {
  const restoredCookie = options.initialSession ? parseCookieHeader(options.initialSession.cookie) : undefined
  const executable = browserCandidates().find(path => existsSync(path))
  if (!executable) throw new AuthError('未找到 Chrome、Edge 或 Chromium。请安装其中一个浏览器，或通过 DOUBAO_BROWSER_PATH 指定浏览器。', 'BROWSER_NOT_FOUND')
  options.signal.throwIfAborted()
  mkdirSync(options.directory, { recursive: true, mode: 0o700 })
  const profile = mkdtempSync(join(options.directory, 'login-browser-'))
  let child: ChildProcess | undefined
  // On Windows, Edge/Chrome can hand off to a new process and let the launcher exit
  // with code 0 while the browser owning --user-data-dir is still starting. A launcher
  // exit alone therefore does not mean the browser failed there; other platforms have
  // no hand-off, so an exit still fails startup immediately.
  let spawnFailed = false
  let exited = false
  let cdp: CdpConnection | undefined
  let closing: Promise<void> | undefined
  const close = (): Promise<void> => closing ??= (async () => {
    await cdp?.call('Browser.close').catch(() => {})
    cdp?.close()
    if (child) {
      await terminateBrowser(child)
      await terminateProfileBrowser(profile)
    }
    for (let attempt = 0; attempt < 10; attempt++) {
      try { rmSync(profile, { recursive: true, force: true }); break } catch { await delay(200) }
    }
  })()
  const abort = () => { void close().catch(() => {}) }
  options.signal.addEventListener('abort', abort, { once: true })
  try {
    child = spawn(executable, [...(options.headless ? ['--headless=new', '--window-size=1280,900'] : []), '--remote-debugging-address=127.0.0.1', '--remote-debugging-port=0', `--user-data-dir=${profile}`, '--no-first-run', '--no-default-browser-check', '--disable-sync', '--new-window', 'about:blank'], { stdio: 'ignore', windowsHide: options.headless === true, detached: false, shell: false })
    child.once('exit', () => { exited = true })
    child.once('error', () => { spawnFailed = true })
    let wsUrl: string | undefined
    const deadline = Date.now() + 20_000
    while (!spawnFailed && !(exited && process.platform !== 'win32')) {
      options.signal.throwIfAborted()
      try {
        const [port, path] = readFileSync(join(profile, 'DevToolsActivePort'), 'utf8').trim().split(/\r?\n/)
        if (/^[0-9]+$/.test(port ?? '') && Number(port) > 0 && Number(port) < 65536 && /^\/devtools\/browser\/[a-zA-Z0-9-]+$/.test(path ?? '')) { wsUrl = `ws://127.0.0.1:${port}${path}`; break }
      } catch { /* The newly launched browser has not written its own port yet. */ }
      if (Date.now() >= deadline) break
      await delay(100, undefined, { signal: options.signal })
    }
    if (!wsUrl) throw new AuthError('独立登录浏览器未能启动，请关闭登录窗口后重试。', 'BROWSER_START_FAILED')
    cdp = await CdpConnection.connect(wsUrl, options.signal)
    const version = await cdp.call('Browser.getVersion')
    const userAgent = typeof version.userAgent === 'string' ? version.userAgent : ''
    let identity: Pick<BrowserSnapshot, 'userAgent' | 'referer' | 'secChUa' | 'query'> = { userAgent, referer: DOUBAO_LOGIN_URL }
    const sessions = new Set<string>()
    let identityPriority = 0
    let identityPending = false
    let navigationNeedsAttention = false
    cdp.onEvent = frame => {
      if (frame.method !== 'Network.requestWillBeSent' || !frame.sessionId || !sessions.has(frame.sessionId)) return
      const request = frame.params?.request as { url?: unknown; headers?: Record<string, unknown> } | undefined
      if (!request || typeof request.url !== 'string') return
      let url: URL
      try { url = new URL(request.url) } catch { return }
      if (url.origin !== 'https://www.doubao.com' || !url.searchParams.has('aid')) return
      const priority = url.pathname === '/chat/completion' ? 3 : url.pathname.startsWith('/alice/') ? 2 : url.searchParams.has('device_id') ? 1 : 0
      if (priority === 0) return
      const query = sanitizeIdentityQuery(url.searchParams)
      const complete = Boolean(query.aid && query.device_id)
      if (identity.query?.aid && identity.query.device_id && (!complete || priority < identityPriority)) return
      identityPriority = complete ? priority : 0
      const headers = Object.fromEntries(Object.entries(request.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]))
      const observedUa = headers['user-agent']
      const secChUa = headers['sec-ch-ua']
      const observedReferer = headers.referer
      let referer = DOUBAO_LOGIN_URL
      if (typeof observedReferer === 'string') { try { const parsed = new URL(observedReferer); if (parsed.origin === 'https://www.doubao.com' && !parsed.username && !parsed.password) { parsed.hash = ''; referer = parsed.href } } catch { /* Keep the fixed official page. */ } }
      identity = { userAgent: typeof observedUa === 'string' ? observedUa : userAgent, referer, query: { ...(identity.query ?? {}), ...query }, ...(typeof secChUa === 'string' ? { secChUa } : {}) }
      if (complete) navigationNeedsAttention = false
    }
    let loginTargetId: string | undefined
    let loginSessionId: string | undefined
    const attachPages = async () => {
      if (loginSessionId) return
      const result = await cdp!.call('Target.getTargets')
      options.signal.throwIfAborted()
      const targets = Array.isArray(result.targetInfos) ? result.targetInfos as Array<{ targetId?: unknown; type?: unknown; url?: unknown }> : []
      // Claim only the blank page created for this login. Other pages are never
      // attached or refreshed, including an already visible QR login page.
      const target = targets.find(target => target.type === 'page' && typeof target.targetId === 'string' && target.url === 'about:blank' && (!loginTargetId || target.targetId === loginTargetId))
      if (!target || typeof target.targetId !== 'string') return
      loginTargetId = target.targetId
      const attached = await cdp!.call('Target.attachToTarget', { targetId: loginTargetId, flatten: true })
      if (typeof attached.sessionId !== 'string') return
      sessions.add(attached.sessionId)
      await cdp!.call('Network.enable', {}, attached.sessionId)
      options.signal.throwIfAborted()
      loginSessionId = attached.sessionId
      if (restoredCookie) {
        await cdp!.call('Storage.setCookies', { cookies: restoredCookie.split(';').map(pair => {
          const at = pair.indexOf('=')
          const name = pair.slice(0, at).trim()
          return { name, value: pair.slice(at + 1).trim(), url: DOUBAO_LOGIN_URL, secure: true, httpOnly: !/(?:csrf|xsrf)/i.test(name) && /^(?:session|sid(?:_|$)|uid(?:_|$)|passport)/i.test(name) }
        }) })
        options.signal.throwIfAborted()
      }
      // Listen before the first real navigation so no reload can invalidate a
      // QR code or interrupt a login that the user has already completed.
      try {
        const navigation = await cdp!.call('Page.navigate', { url: DOUBAO_LOGIN_URL }, loginSessionId)
        navigationNeedsAttention = typeof navigation.errorText === 'string' && Boolean(navigation.errorText)
      } catch (error) {
        // A slow navigation or net::ERR_ABORTED can recover in this same tab.
        // Retain its listener rather than discarding the user's login window.
        if (error instanceof AuthError && error.code === 'BROWSER_TIMEOUT') navigationNeedsAttention = true
        else throw error
      }
    }
    return {
      async verifySession(signal) {
        signal.throwIfAborted()
        if (cdp!.socket.readyState !== 1) throw new AuthError('登录浏览器已关闭，账号核验未完成。', 'BROWSER_CLOSED')
        await abortableIdentity(attachPages(), signal)
        if (!loginSessionId) throw new AuthError('无法定位本次独立登录页面，已停止核验。', 'BROWSER_PROTOCOL', 502)
        const pageDeadline = Date.now() + 10_000
        for (;;) {
          signal.throwIfAborted()
          let ready = false
          try {
            const state = await abortableIdentity(cdp!.call('Runtime.evaluate', {
              expression: `({ready:document.readyState==='complete'&&location.origin==='https://www.doubao.com',wrongOrigin:location.href!=='about:blank'&&location.origin!=='https://www.doubao.com'})`, returnByValue: true,
            }, loginSessionId), signal)
            const page = (state.result as { value?: { ready?: unknown; wrongOrigin?: unknown } } | undefined)?.value
            if (page?.wrongOrigin) throw new AuthError('账号核验页面已离开豆包官方来源，已停止请求。', 'BROWSER_PAGE_CHANGED', 409)
            ready = page?.ready === true
          } catch (error) {
            signal.throwIfAborted()
            if (!(error instanceof AuthError) || !['BROWSER_PROTOCOL', 'BROWSER_TIMEOUT'].includes(error.code) || Date.now() >= pageDeadline) throw error
          }
          if (ready) break
          if (Date.now() >= pageDeadline) throw new AuthError('豆包官方页面尚未就绪，请在登录窗口检查网络后重试。', 'BROWSER_NAVIGATION_FAILED', 502)
          await delay(100, undefined, { signal })
        }
        // Let the page enforce its network deadline, with time to return its result over CDP.
        const evaluated = await abortableIdentity(cdp!.call('Runtime.evaluate', { expression: loginIdentityPageProgram(), awaitPromise: true, returnByValue: true }, loginSessionId, IDENTITY_REQUEST_TIMEOUT_MS + 1000), signal)
        signal.throwIfAborted()
        if (evaluated.exceptionDetails) throw new AuthError('官方页面账号核验未完成，请重新登录。', 'BROWSER_PROTOCOL', 502)
        return pageIdentity((evaluated.result as { value?: unknown } | undefined)?.value)
      },
      async snapshot(signal) {
        signal.throwIfAborted()
        if (cdp!.socket.readyState !== 1) throw new AuthError('登录浏览器已关闭，登录未完成。', 'BROWSER_CLOSED')
        await attachPages()
        const result = await cdp!.call('Storage.getCookies')
        const rows = Array.isArray(result.cookies) ? result.cookies as Array<{ name?: unknown; value?: unknown; domain?: unknown; expires?: unknown }> : []
        const cookies = new Map<string, string>()
        rows.sort((a, b) => String(b.domain).length - String(a.domain).length)
        for (const row of rows) {
          const domain = typeof row.domain === 'string' ? row.domain.replace(/^\./, '') : ''
          if (!(domain === 'doubao.com' || domain === 'www.doubao.com') || typeof row.name !== 'string' || typeof row.value !== 'string' || (typeof row.expires === 'number' && row.expires > 0 && row.expires * 1000 < Date.now())) continue
          if (!/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(row.name) || /[;\s\u0000-\u001f\u007f]/.test(row.value)) continue
          if (!cookies.has(row.name)) cookies.set(row.name, row.value)
        }
        if (!cookies.get('sessionid')) return undefined
        if (!identity.query?.aid || !identity.query.device_id) { identityPending = true; return undefined }
        identityPending = false
        return { cookie: [...cookies].map(([name, value]) => `${name}=${value}`).join('; '), ...identity, capturedAt: new Date().toISOString() }
      },
      async close() { options.signal.removeEventListener('abort', abort); await close() },
      progress: () => navigationNeedsAttention ? '豆包登录页面暂时无法打开，请在当前窗口检查网络或刷新页面，无需重新添加账号。' : identityPending ? '已检测到登录会话，仍需获取工作模式的请求参数。请在此浏览器切到「工作」并手动发送一条消息，插件不会自动发送。' : '请在弹出的独立浏览器中扫码或使用手机号登录豆包。',
    }
  } catch (error) { options.signal.removeEventListener('abort', abort); await close(); throw error }
}
/**
 * Terminate browser processes that still use one call's unique profile directory.
 *
 * On Windows the spawned launcher can exit with code 0 after handing off to a new
 * browser process, so taskkill on the launcher pid cannot reach the actual browser.
 * The unique profile path matches only the browser started for this call.
 * @param {string} profile Absolute profile directory created for this call.
 */
export async function terminateProfileBrowser(profile: string): Promise<void> {
  if (process.platform !== 'win32' || typeof profile !== 'string') return
  // Only a profile directory created for one call is safe to match by command line.
  // A broad path would otherwise terminate unrelated Chromium processes.
  const leaf = profile.split(/[\\/]/).pop() ?? ''
  if (!/^(?:login|checkin)-browser-.{6,}$/.test(leaf)) return
  const escaped = profile.replace(/'/g, "''")
  // Match every process that owns this unique profile instead of a fixed browser
  // name list, so browsers selected through DOUBAO_BROWSER_PATH are cleaned up too.
  // The script travels base64-encoded: with -Command the profile path would be on
  // the PowerShell command line and the query would match PowerShell itself.
  const script = `Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -and $_.CommandLine.IndexOf('${escaped}', [System.StringComparison]::OrdinalIgnoreCase) -ge 0 } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }`
  const encoded = Buffer.from(script, 'utf16le').toString('base64')
  await new Promise<void>(resolve => {
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], { windowsHide: true, timeout: 8000 }, () => resolve())
  })
}
export async function terminateBrowser(child: ChildProcess): Promise<void> {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return
  if (process.platform === 'win32') {
    await new Promise<void>(resolve => { execFile('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, timeout: 5000 }, () => resolve()) })
  } else {
    try { child.kill('SIGTERM') } catch { /* already closed */ }
    await Promise.race([new Promise<void>(resolve => { child.once('exit', () => resolve()) }), delay(1000)])
    if (child.exitCode === null && child.signalCode === null) { try { child.kill('SIGKILL') } catch { /* already closed */ } }
  }
}
