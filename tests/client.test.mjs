import assert from 'node:assert/strict'
import { onTestFinished, test } from 'vitest'
import vm from 'node:vm'
import { readFileSync } from 'node:fs'

const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
function load(fetch = async () => ({ ok: true, json: async () => ({ ok: true }) }), options = {}) {
  let exported
  const styles = new Map()
  const document = options.document || {
    getElementById: (id) => styles.get(id),
    createElement: () => ({ textContent: '', remove() { styles.delete(this.id) } }),
    head: { appendChild: (tag) => styles.set(tag.id, tag) },
  }
  vm.runInNewContext(source, {
    window: { document, Blob: options.Blob || Blob, URL: options.URL || URL, __ModuleLoader__: { load(module) { assert.equal(module.id, 'dsh-doubao-dock'); exported = module.factory((id) => { if (id === 'react-dom') return { createPortal: (node) => node }; assert.equal(id, 'react'); return { createElement: (type, props, ...children) => ({ type, props, children }) } }) } } },
    fetch, document, AbortController, Blob: options.Blob || Blob, URL: options.URL || URL,
    setTimeout: options.setTimeout || setTimeout, clearTimeout,
  })
  return { exported, styles }
}
const model = { id: 'doubao-work-example', modelItemKey: 'example', mode: 'work', source: 'manual', name: 'Example', enabled: true, contextWindow: 128000, maxTokens: 8192, images: false, reasoning: false, tools: true, thinking: 'auto' }
function accountBackupFixture(count = 1) {
  return { format: 'dsh-doubao-dock.accounts', version: 1, exportedAt: '2026-11-29T01:00:00.000Z', accounts: Array.from({ length: count }, (_, index) => ({
    label: `备份账号 ${index + 1}`,
    session: { cookie: `sessionid=fixture-backup-secret-${index + 1}`, userAgent: 'Fixture Browser/1.0', referer: 'https://www.doubao.com/chat/', query: { aid: 'fixture-app', device_id: `fixture-device-${index + 1}` }, capturedAt: '2026-11-29T00:00:00.000Z' },
  })) }
}
function accountBackupFile(value, overrides = {}) {
  const content = typeof value === 'string' ? value : JSON.stringify(value)
  return { name: 'fixture-accounts.json', type: 'application/json', size: Buffer.byteLength(content), text: async () => content, ...overrides }
}

test('registers the settings section and composer credit chip, then removes its stylesheet on disposal', () => {
  const { exported, styles } = load()
  const registrations = []
  const disposers = []
  const slots = []
  exported.apply({
    effect: (callback) => { disposers.push(callback()) },
    slots: { inject: (slot, callback) => { slots.push(slot); disposers.push(callback()) }, register: (entry, component) => { registrations.push({ entry, component }); return () => registrations.splice(registrations.findIndex((r) => r.entry === entry), 1) } },
  })
  assert.deepEqual(Array.from(exported.inject), ['slots'])
  assert.equal(registrations[0].entry.id, 'dsh-doubao-dock')
  assert.equal(registrations[0].component, exported.__test.SettingsPage)
  assert.deepEqual(slots, ['settings.section', 'settings.section.icon', 'conversation.input.dock', 'conversation.input.right'])
  assert.ok(registrations.some((registration) => registration.entry.id === 'dsh-doubao-dock-credits' && registration.component === exported.__test.ComposerAccountChip))
  assert.equal(styles.size, 1)
  disposers.reverse().forEach((dispose) => dispose?.())
  assert.equal(styles.size, 0)
  assert.equal(registrations.length, 0)
})

test('settings stylesheet stays aligned with the offline prototype', () => {
  const prototype = readFileSync(new URL('../docs/prototype/plugin-settings.html', import.meta.url), 'utf8')
  const start = prototype.indexOf('.dbd{')
  const end = prototype.indexOf('`', start)
  assert.ok(start >= 0 && end > start, 'the prototype must contain the shared CSS template')
  const prototypeCss = vm.runInNewContext('`' + prototype.slice(start, end) + '`')
  assert.equal(load().exported.__test.CSS.trim(), prototypeCss.trim())
})

test('quota popover keeps long refresh errors inside the viewport', () => {
  const css = load().exported.__test.CSS
  assert.match(css, /\.dbd-pool-credit-breakdown\{[^}]*width:min\(360px,calc\(100cqi - 28px\),calc\(100vw - 120px\)\)/)
  assert.match(css, /\.dbd-pool-credit-breakdown\{[^}]*min-width:min\(250px,calc\(100cqi - 28px\),calc\(100vw - 120px\)\)/)
  assert.match(css, /\.dbd-pool-credit-breakdown \.dbd-description\{[^}]*overflow-wrap:anywhere/)
})

test('reads state and posts JSON without browser credential persistence', async () => {
  const calls = []
  const { exported } = load(async (url, options) => { calls.push({ url, options }); return { ok: true, json: async () => ({ ok: true, saved: true }) } })
  const api = exported.__test.request
  await api('/state')
  const backup = accountBackupFixture()
  const result = await api('/accounts/import-file', { backup })
  assert.equal(result.saved, true)
  assert.equal(calls[0].url, '/plugins/dsh-doubao-dock/state')
  assert.equal(calls[0].options.method, 'GET')
  assert.equal(calls[0].options.body, undefined)
  assert.equal(calls[1].options.method, 'POST')
  assert.equal(calls[1].options.headers['content-type'], 'application/json')
  assert.equal(calls[1].url, '/plugins/dsh-doubao-dock/accounts/import-file')
  assert.deepEqual(JSON.parse(calls[1].options.body), { backup })
  assert.doesNotMatch(source, /localStorage|sessionStorage|dangerouslySetInnerHTML/)
})

test('surfaces upstream errors and distinguishes non-JSON host responses', async () => {
  const rejected = load(async () => ({ ok: false, status: 401, json: async () => ({ ok: false, error: '豆包登录已失效' }) })).exported
  await assert.rejects(rejected.__test.request('/accounts/check', {}), /豆包登录已失效/)
  const nonJson = load(async () => ({ ok: true, json: async () => { throw new Error('bad') } })).exported
  await assert.rejects(nonJson.__test.request('/state'), /有效 JSON/)
  const offline = load(async () => { throw new Error('offline') }).exported
  await assert.rejects(offline.__test.request('/state'), /无法连接插件服务/)
})

test('abort remains an abort and does not become a misleading network error', async () => {
  const abort = new Error('cancelled'); abort.name = 'AbortError'
  const { exported } = load(async () => { throw abort })
  await assert.rejects(exported.__test.request('/state'), (error) => error === abort)
})

test('missing plugin routes report the endpoint and reload instruction without retrying POST or exposing response data', async () => {
  for (const response of [
    new Response(null, { status: 404 }),
    new Response('<!doctype html><p>private-response-secret</p>', { status: 404, headers: { 'content-type': 'text/html; charset=utf-8' } }),
    new Response(JSON.stringify({ ok: false, error: 'private-response-secret' }), { status: 404, headers: { 'content-type': 'application/json' } }),
  ]) {
    const calls = []
    const api = load(async (url, options) => { calls.push({ url, options }); return response }).exported.__test.request
    await assert.rejects(api('/accounts/check?token=private-query-secret', { secret: 'private-body-secret' }), (error) => {
      assert.match(error.message, /POST \/plugins\/dsh-doubao-dock\/accounts\/check；HTTP 404；Content-Type: (未提供|text\/html|application\/json)/)
      assert.match(error.message, /插件接口尚未加载/)
      assert.match(error.message, /请在插件管理中重新加载豆包驿站/)
      assert.doesNotMatch(error.message, /private-|token=|<!doctype/)
      return true
    })
    assert.equal(calls.length, 1, 'an unavailable write endpoint must not trigger a retry')
    assert.equal(calls[0].options.method, 'POST')
  }
})

test('non-JSON diagnostics distinguish a returned webpage from an empty host error', async () => {
  const html = load(async () => new Response('<!doctype html><div>private-response-secret</div>', { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } })).exported.__test.request
  await assert.rejects(html('/state'), (error) => {
    assert.match(error.message, /插件 API 返回了网页/)
    assert.match(error.message, /GET \/plugins\/dsh-doubao-dock\/state；HTTP 200；Content-Type: text\/html/)
    assert.doesNotMatch(error.message, /private-|<!doctype/)
    return true
  })
  const empty = load(async () => new Response(null, { status: 502 })).exported.__test.request
  await assert.rejects(empty('/state'), /未返回有效 JSON（GET \/plugins\/dsh-doubao-dock\/state；HTTP 502；Content-Type: 未提供）/)
})

test('aborted response bodies retain AbortError and non-object JSON responses are rejected', async () => {
  const abort = new Error('cancelled while reading'); abort.name = 'AbortError'
  const api = load(async () => ({ ok: true, status: 200, json: async () => { throw abort } })).exported.__test.request
  await assert.rejects(api('/state'), (error) => error === abort)
  for (const value of [null, [], 'unexpected', 42]) {
    const request = load(async () => new Response(JSON.stringify(value), { headers: { 'content-type': 'application/json' } })).exported.__test.request
    await assert.rejects(request('/state'), /JSON 格式无效（GET \/plugins\/dsh-doubao-dock\/state；HTTP 200；Content-Type: application\/json）/)
  }
})

test('model validation catches duplicate IDs and invalid token budgets before saving', () => {
  const validate = load().exported.__test.validateModels
  assert.equal(validate([model]), null)
  assert.match(validate([model, { ...model }]), /重复/)
  assert.match(validate([{ ...model, contextWindow: 0 }]), /上下文长度/)
  assert.match(validate([{ ...model, maxTokens: 8193 }]), /最大输出/)
  assert.match(validate([{ ...model, maxTokens: 1.5 }]), /最大输出/)
  assert.match(validate([{ ...model, thinking: 'unsupported' }]), /思考模式/)
  assert.match(validate([{ ...model, modelItemKey: '' }]), /工作模型 Key/)
  assert.equal(validate([{ ...model, images: true }]), null)
  assert.match(validate([{ ...model, id: 'image-gen', images: true }]), /图片输入/)
  assert.match(validate([{ ...model, mode: 'chat' }]), /来源/)
  assert.equal(validate([{ ...model, contextWindow: 128001 }]), null)
  assert.equal(validate([{ ...model, contextWindow: 512000 }]), null)
  assert.match(validate([{ ...model, contextWindow: 1000001 }]), /上下文长度/)
  assert.equal(validate([]), null)
})

test('cached account timestamps retain local-time formatting and invalid-date fallback', () => {
  const { prettyTime } = load().exported.__test
  for (const value of ['2030-02-01T01:02:03.000Z', '2030-02-01T16:59:59.000Z', 0]) {
    assert.equal(prettyTime(value), new Date(value).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }))
  }
  assert.equal(prettyTime('invalid'), '未记录')
})

test('model price metadata retains explicit prices without ranking or excluding unknown and disabled models', () => {
  const { modelCreditCost, rankTestModels } = load().exported.__test
  assert.equal(rankTestModels, undefined)
  assert.equal(modelCreditCost({ badge: '0.2x', enabled: true }).label, '0.2x')
  assert.equal(modelCreditCost({ badge: '免费', enabled: true }).free, true)
  assert.equal(modelCreditCost({ badge: '0x', enabled: false }).value, 0)
  assert.equal(modelCreditCost({ badge: '演示倍率', enabled: true }), null)
})

test('model campaign badges retain upstream text, highlight promotions and keep plain ratios neutral', () => {
  const { modelBadges } = load().exported.__test
  const configured = { badge: '新上线 0.80x · 限时优惠 0.01x · 小额免费 · 0.65x · 0.65x' }
  assert.deepEqual(Array.from(modelBadges(configured), tag => [tag.text, tag.promo]), [
    ['新上线 0.80x', true], ['限时优惠 0.01x', true], ['小额免费', true], ['0.65x', false],
  ])
  assert.equal(modelBadges({}).length, 0)
})

test('limited-free promotions do not override an explicit multiplier or imply an unlimited free model', () => {
  const { modelCreditCost } = load().exported.__test
  assert.equal(modelCreditCost({ badge: '小额免费' }), null)
  assert.equal(modelCreditCost({ name: '免费模型', badge: '新上线' }), null)
  assert.equal(modelCreditCost({ badge: '小额免费 · 0.65x' }).value, 0.65)
  assert.equal(modelCreditCost({ badge: '限时优惠 0.01x' }).value, 0.01)
  assert.equal(modelCreditCost({ badge: '新上线 0.80x' }).value, 0.8)
  assert.equal(modelCreditCost({ badge: '小额免费 · 0.65x' }).label, '0.65x')
})


test('manual sessions require real request identity parameters and login polling has terminal states', () => {
  const { parseQuery, isLoggingIn } = load().exported.__test
  assert.throws(() => parseQuery('not-json'), /有效的 JSON/)
  assert.throws(() => parseQuery('[]'), /JSON 对象/)
  assert.throws(() => parseQuery('{"aid":"1"}'), /device_id/)
  assert.throws(() => parseQuery('{"aid":1,"device_id":"x"}'), /字符串/)
  assert.equal(parseQuery('{"aid":"1","device_id":"test-device"}').device_id, 'test-device')
  for (const state of ['starting', 'waiting']) assert.equal(isLoggingIn({ state }), true)
  for (const state of ['idle', 'success', 'error', 'cancelled']) assert.equal(isLoggingIn({ state }), false)
})

test('work client has no Ark credential entry and advertises truthful bridge and quota states', () => {
  assert.doesNotMatch(source, /API Key|Base URL|volces\.com|volcengine|apiKey|baseUrl|environmentOverride/)
  assert.match(source, /添加账号/)
  assert.match(source, /\/login\/status/)
  assert.match(source, /\/login\/cancel/)
  assert.doesNotMatch(source, /['"`]\/accounts\/import['"`]|高级：导入会话|粘贴完整.*Cookie/)
  assert.match(source, /modelItemKey/)
  assert.match(source, /豆包工作模型 · 账号与积分管理/)
  assert.match(source, /Number\.isFinite\(accountQuota\?\.available\)/)
})

/** Small effect runner for the actual page; no browser or real account is used. */
function pageHarness(reply, initial, renderEntry, options = {}) {
  const hooks = [], timers = new Map(), requests = [], confirmations = []
  let exported, cursor = 0, tree, scheduled = false, timerId = 0, disposed = false
  const effects = []
  const schedule = () => {
    if (scheduled || disposed) return
    scheduled = true
    queueMicrotask(() => { scheduled = false; if (!disposed) render() })
  }
  const React = {
    Fragment: Symbol('fragment'),
    createElement: (type, props, ...children) => ({ type, props: { ...props, children: children.flat(Infinity) } }),
    useState(value) {
      const index = cursor++
      hooks[index] ??= { value: typeof value === 'function' ? value() : value }
      return [hooks[index].value, (next) => {
        const value = typeof next === 'function' ? next(hooks[index].value) : next
        if (!Object.is(value, hooks[index].value)) { hooks[index].value = value; schedule() }
      }]
    },
    useRef(value) { const index = cursor++; return hooks[index] ??= { current: value } },
    useCallback(fn, deps) {
      const index = cursor++, previous = hooks[index]
      if (!previous || deps.some((v, i) => v !== previous.deps[i])) hooks[index] = { deps, fn }
      return hooks[index].fn
    },
    useEffect(fn, deps) {
      const index = cursor++, previous = hooks[index]
      if (!previous || deps.some((v, i) => v !== previous.deps[i])) {
        hooks[index] = { deps, cleanup: previous?.cleanup }
        effects.push(() => { previous?.cleanup?.(); hooks[index].cleanup = fn() })
      }
    },
  }
  vm.runInNewContext(source, {
    window: { document: options.document, Blob: options.Blob || Blob, URL: options.URL || URL, confirm: (message) => { confirmations.push(message); return typeof options.confirm === 'function' ? options.confirm(message) : options.confirm ?? true }, __ModuleLoader__: { load: (definition) => { exported = definition.factory((id) => id === 'react-dom' ? { createPortal: (node) => node } : React) } } },
    fetch: async (url, options) => {
      const path = url.replace('/plugins/dsh-doubao-dock', '')
      requests.push({ path, options })
      const result = await reply(path, options)
      if (result instanceof Response) return result
      return { ok: true, json: async () => result }
    },
    AbortController, Blob: options.Blob || Blob, URL: options.URL || URL,
    Date: options.Date || Date,
    ...(options.document ? { document: options.document } : {}),
    setTimeout: (fn, ms) => { const id = ++timerId; timers.set(id, { fn, ms }); return id },
    clearTimeout: (id) => timers.delete(id),
    setInterval: (fn, ms) => { const id = ++timerId; timers.set(id, { fn, ms }); return id },
    clearInterval: (id) => timers.delete(id),
  })
  function render() { cursor = 0; tree = renderEntry ? renderEntry(exported.__test) : exported.__test.SettingsPage(); options.beforeEffects?.({ timers, requests, tree }); while (effects.length) effects.shift()() }
  const flush = async () => { for (let i = 0; i < 48; i++) await Promise.resolve() }
  function walk(node, predicate) {
    if (!node || typeof node !== 'object') return undefined
    if (predicate(node)) return node
    for (const child of node.props?.children || []) { const found = walk(child, predicate); if (found) return found }
  }
  const textOf = (node) => node === undefined || node === null || typeof node === 'boolean' ? '' : typeof node !== 'object' ? String(node) : (node.props?.children || []).map(textOf).join('')
  render()
  return {
    flush, requests, timers, confirmations, textOf, rerender: render,
    get text() { return textOf(tree) },
    find: (predicate) => walk(tree, predicate),
    button: (text) => walk(tree, (node) => node.type?.name === 'Button' && textOf(node) === text),
    async clickTab(name) { const tab = walk(tree, (node) => node.props?.role === 'tab' && textOf(node).startsWith(name)); assert.ok(tab); tab.props.onClick(); await flush() },
    async tick() { const [id, timer] = Array.from(timers.entries()).find(([, timer]) => timer.ms === 2000) || []; assert.ok(timer, 'expected login poll timer'); timers.delete(id); assert.equal(timer.ms, 2000); await timer.fn(); await flush() },
    unmount() { disposed = true; hooks.forEach((hook) => hook?.cleanup?.()) },
  }
}
const workState = () => ({ ok: true, version: '0.1.0', provider: 'doubao', accounts: [], activeAccountId: null, models: [], activities: [], autoSwitch: false, accountPoolIds: [], checkinEnabled: false, autoCheckin: false, checkinTimezone: 'Asia/Shanghai', configDir: '/example', login: { state: 'idle' } })

test('the settings header links to the Doubao Dock repository for starring', async () => {
  const app = pageHarness(async () => workState())
  onTestFinished(() => app.unmount())
  await app.flush()
  const header = app.find(node => node.type === 'header')
  const link = header.props.children.find(node => node.type === 'a' && app.textOf(node) === '点个 Star')
  assert.ok(link)
  assert.equal(link.props.href, 'https://github.com/Jensen0925/dsh-doubao-dock')
  assert.equal(link.props.title, link.props.href)
  assert.equal(link.props.target, '_blank')
  assert.equal(link.props.rel, 'noopener noreferrer')
  assert.deepEqual(link.props.children.map(child => child.props?.name ?? child), ['github', '点个 Star', 'star'])
})

test('settings keep four tabs even when an older server advertises studio', async () => {
  const app = pageHarness(async () => ({ ...workState(), studio: true }))
  onTestFinished(() => app.unmount())
  await app.flush()
  const tabs = app.find(node => node.props?.role === 'tablist')
  assert.deepEqual(tabs.props.children.map(tab => tab.props.id), [
    'dbd-tab-accounts', 'dbd-tab-models', 'dbd-tab-activities', 'dbd-tab-diagnostics',
  ])
  assert.equal(app.find(node => node.type?.name === 'Studio'), undefined)
})

test('settings show the plugin version only in diagnostics', async () => {
  const state = workState()
  const app = pageHarness(async () => state)
  onTestFinished(() => app.unmount())
  await app.flush()
  assert.equal(app.text.includes(state.version), false)
  await app.clickTab('诊断')
  const heading = app.find(node => node.type === 'h2' && app.textOf(node) === '状态与诊断')
  assert.ok(heading)
  const row = app.find(node => node.props?.children?.[0] === heading)
  assert.equal(app.textOf(row.props.children[1]), 'v' + state.version)
  assert.equal(app.text.split(state.version).length, 2)
})

test.each([false, true])('unavailable credentials leave login usable and explain recovery backup state: %s', async pendingBackup => {
  const state = { ...workState(), credentialRecovery: { accountCount: 2, accounts: [{ id: 'a', label: 'Unavailable' }], backupFiles: [], pendingBackup } }
  const app = pageHarness(async path => { assert.equal(path, '/state'); return state })
  try {
    await app.flush()
    const notice = app.find(node => node.props?.className === 'dbd-notice dbd-notice-warning')
    assert.ok(notice)
    assert.match(app.textOf(notice), /2 个账号需要重新登录/)
    assert.match(app.textOf(notice), pendingBackup ? /原配置仍保留.*写入权限/ : /原配置已隔离备份/)
    assert.ok(app.button('添加账号'))
    assert.equal(app.button('添加账号').props.disabled, false)
  } finally { app.unmount() }
})
function checkinButton(app) { return app.button('一键签到') || app.button('逐个签到中…') }
function quotaText(app, accountId) {
  const account = app.find((node) => node.props?.className === 'dbd-account' && (accountId ? node.props['data-account-id'] === accountId : node.props['data-active'] === true))
  assert.ok(account, `expected ${accountId || 'the current'} account row`)
  const findQuota = (node) => node?.type === 'details' && node.props?.className === 'dbd-pool-credits' ? node : (node?.props?.children || []).map(findQuota).find(Boolean)
  const quota = findQuota(account)
  assert.ok(quota, 'each account must expose its own allowance in an expandable details element')
  const summary = quota.props.children.find((node) => node?.type === 'summary')
  assert.ok(summary?.props.children.some((node) => node?.type === 'strong'), 'the allowance summary must emphasize its numeric balance')
  return app.textOf(quota)
}
function accountSwitchButton(app, label) {
  const button = app.find((node) => node.props?.['aria-label'] === `切换至 ${label}`)
  assert.ok(button, `expected an account switch action for ${label}`)
  return button
}
function selectModelFilter(app, text) {
  assert.ok(['全部模型', '已启用'].includes(text), `unsupported model filter ${text}`)
  const control = app.find((node) => node.props?.role === 'switch' && node.props?.['aria-label'] === '仅显示已启用模型')
  assert.ok(control, 'enabled-only filtering must use the prototype switch')
  const enabled = control.props['aria-checked'] === true || control.props['aria-checked'] === 'true'
  if (enabled !== (text === '已启用')) control.props.onClick()
}
function checkinDay(time = Date.now()) { return new Date(time + 8 * 60 * 60 * 1000).toISOString().slice(0, 10) }
function manualCheckinState() {
  return { ...workState(), checkinEnabled: true, autoCheckin: false, models: [{ ...model }], accounts: [
    { id: 'a', label: '主账号', quota: { available: 20, windows: [] } },
    { id: 'b', label: '备用账号', quota: { available: 40, windows: [] } },
  ], activeAccountId: 'a' }
}

function accountAutoSwitch(app) {
  const control = app.find((node) => node.props?.role === 'switch' && node.props?.['aria-label'] === '账号自动切换')
  assert.ok(control, 'the account pool must expose its own automatic switching control')
  return control
}

function autoCheckinSwitch(app) {
  return app.find((node) => node.props?.role === 'switch' && node.props?.['aria-label'] === '自动签到')
}

test('check-in review requires a read-only status confirmation before a single-account retry appears', async () => {
  const day = checkinDay()
  const account = { id: 'review', label: '待核对账号', checkin: { date: day, checkedAt: new Date().toISOString(), status: 'error', code: 'CHECKIN_UNCONFIRMED', message: '提交结果不明确。' } }
  let plan = { state: 'review', message: '提交结果不明确。' }
  const calls = [], outcomes = []
  const run = async (path, data, success) => {
    calls.push({ path, data })
    const result = path === '/checkin/status' ? { checkinCheck: { date: day, status: 'pending' }, confirmedPending: true } : { checkin: { status: 'success', reward: 12 } }
    if (path === '/checkin/status') plan = { state: 'retry' }
    const outcome = success?.(result)
    outcomes.push(outcome)
    return outcome
  }
  const app = pageHarness(async () => ({}), null, ui => ui.AccountCheckinStatus({ account, checkin: account.checkin, checking: false, queryFailed: false, plan, busy: '', login: { state: 'idle' }, run }))
  onTestFinished(() => app.unmount())
  assert.equal(app.find(node => node.props?.['aria-label'] === '单独重试签到 — 待核对账号'), undefined)
  const inspect = app.find(node => node.props?.['aria-label'] === '检查豆包签到状态 — 待核对账号')
  assert.ok(inspect)
  await inspect.props.onClick(); await app.flush()
  assert.equal(JSON.stringify(calls), JSON.stringify([{ path: '/checkin/status', data: { id: 'review' } }]))
  assert.match(outcomes[0], /已确认今日未签到，可安全重试/)
  app.rerender()
  const retry = app.find(node => node.props?.['aria-label'] === '单独重试签到 — 待核对账号')
  assert.ok(retry)
  await retry.props.onClick(); await app.flush()
  assert.equal(JSON.stringify(calls[1]), JSON.stringify({ path: '/checkin', data: { id: 'review' } }))
  assert.match(outcomes[1], /新增领取 12 积分/)
})

test('unknown check-in errors never expose a retry action and summaries count only confirmed rewards', () => {
  const day = checkinDay()
  const account = { id: 'unknown', label: '未知失败账号', checkin: { date: day, status: 'error', code: 'FUTURE_UNKNOWN_CODE', message: '失败原因未知。' } }
  const app = pageHarness(async () => ({}), null, ui => ui.AccountCheckinStatus({ account, checkin: account.checkin, checking: false, queryFailed: false, plan: undefined, busy: '', login: { state: 'idle' }, run: () => { throw new Error('must not submit a claim') } }))
  onTestFinished(() => app.unmount())
  assert.equal(app.find(node => node.props?.['aria-label'] === '单独重试签到 — 未知失败账号'), undefined)
  assert.match(app.text, /签到失败/)
  app.unmount()

  const state = { ...manualCheckinState(), checkinPlans: { a: { state: 'done' }, b: { state: 'review' } } }
  state.accounts[0].checkin = { date: day, status: 'success', reward: 12 }
  state.accounts[1].checkin = { date: day, status: 'success' }
  const summary = pageHarness(async () => ({}), null, ui => ui.CheckinSummary({ state, busy: '', login: { state: 'idle' }, run: () => undefined, checkinAll: () => undefined }))
  onTestFinished(() => summary.unmount())
  assert.match(summary.text, /新增领取 2 个 · \+12 积分/)
  assert.doesNotMatch(summary.text, /待核对 1 个/, 'a confirmed success overrides a stale review flag')
  assert.doesNotMatch(summary.text, /\+999/)
})

test('automatic check-in defaults off for old state responses and exposes its execution conditions without sending claims', async () => {
  const state = manualCheckinState()
  delete state.autoCheckin
  const app = modelPageHarness(state)
  onTestFinished(() => app.unmount()); await app.flush()
  const control = autoCheckinSwitch(app)
  assert.ok(control)
  assert.equal(control.props['aria-checked'], false)
  assert.equal(Boolean(control.props.disabled), false)
  assert.equal(control.props['aria-describedby'], 'dbd-auto-checkin-hint')
  assert.match(app.text, /默认关闭.*每天北京时间 09:00 起.*全部账号.*9 点后开启或启动插件.*自动跳过/)
  assert.equal(app.requests.some((call) => call.path.startsWith('/checkin')), false)
})

test('automatic check-in posts explicit preferences, follows confirmed state and persists across page remounts', async () => {
  const state = manualCheckinState()
  const reply = (path, options) => {
    assert.equal(path, '/checkin/settings')
    const body = JSON.parse(options.body)
    assert.equal(typeof body.enabled, 'boolean')
    state.autoCheckin = body.enabled
    return structuredClone(state)
  }
  const app = modelPageHarness(state, reply)
  onTestFinished(() => app.unmount()); await app.flush()
  await autoCheckinSwitch(app).props.onClick(); await app.flush()
  assert.equal(autoCheckinSwitch(app).props['aria-checked'], true)
  assert.match(app.text, /已开启自动签到/)
  const restored = modelPageHarness(state, reply)
  onTestFinished(() => restored.unmount()); await restored.flush()
  assert.equal(autoCheckinSwitch(restored).props['aria-checked'], true)
  await autoCheckinSwitch(restored).props.onClick(); await restored.flush()
  assert.equal(autoCheckinSwitch(restored).props['aria-checked'], false)
  assert.match(restored.text, /已关闭自动签到/)
  const reopened = modelPageHarness(state, reply)
  onTestFinished(() => reopened.unmount()); await reopened.flush()
  assert.equal(autoCheckinSwitch(reopened).props['aria-checked'], false)
  assert.deepEqual(app.requests.filter((call) => call.path === '/checkin/settings').map((call) => JSON.parse(call.options.body)), [{ enabled: true }])
  assert.deepEqual(restored.requests.filter((call) => call.path === '/checkin/settings').map((call) => JSON.parse(call.options.body)), [{ enabled: false }])
  for (const instance of [app, restored, reopened]) {
    assert.equal(instance.confirmations.length, 0)
    assert.equal(instance.requests.some((call) => call.path === '/checkin' || call.path === '/checkin/all'), false)
  }
})

test.each(['cached', 'pending'])('automatic check-in settings apply every returned balance and protect it from a %s quota read', async (initialQuota) => {
  const state = manualCheckinState()
  for (const account of state.accounts) account.health = { state: 'available', checkedAt: new Date().toISOString() }
  let finishOldQuota
  const app = pageHarness(async (path, options) => {
    if (path === '/state') return structuredClone(state)
    if (path === '/quota') {
      if (initialQuota === 'pending') return new Promise((resolve) => { finishOldQuota = resolve })
      return { accountId: 'a', quota: structuredClone(state.accounts[0].quota) }
    }
    assert.equal(path, '/checkin/settings')
    state.autoCheckin = JSON.parse(options.body).enabled
    state.accounts[0].quota = { available: 55, planName: '更新后的主套餐', windows: [{ name: '套餐积分', remaining: 55, total: 100, unit: '积分' }] }
    state.accounts[1].quota = { available: 88, planName: '更新后的备用套餐', windows: [{ name: '套餐积分', remaining: 88, total: 100, unit: '积分' }] }
    return structuredClone(state)
  })
  onTestFinished(() => app.unmount()); await app.flush()
  assert.match(quotaText(app, 'a'), /积分20/); assert.match(quotaText(app, 'b'), /积分40/)
  const readsBefore = app.requests.filter((call) => call.path === '/state').length
  await autoCheckinSwitch(app).props.onClick(); await app.flush()
  assert.match(quotaText(app, 'a'), /积分55.*更新后的主套餐.*55 \/ 100 积分/)
  assert.match(quotaText(app, 'b'), /积分88.*更新后的备用套餐.*88 \/ 100 积分/)
  assert.equal(app.requests.filter((call) => call.path === '/state').length, readsBefore, 'the complete settings response supplies the confirmed balances')
  if (initialQuota === 'pending') {
    assert.equal(typeof finishOldQuota, 'function')
    finishOldQuota({ accountId: 'a', quota: { available: 999999, windows: [] } }); await app.flush()
    assert.match(quotaText(app, 'a'), /积分55/)
    assert.doesNotMatch(quotaText(app, 'a'), /999,999/)
    assert.match(quotaText(app, 'b'), /积分88/)
  }
})

test('confirmed automatic check-in preferences broadcast fresh balances to the mounted composer and its popover', async () => {
  const state = manualCheckinState()
  for (const account of state.accounts) account.health = { state: 'available', checkedAt: new Date().toISOString() }
  const app = pageHarness(async (path, options) => {
    if (path === '/state') return structuredClone(state)
    if (path === '/quota') return { accountId: 'a', quota: structuredClone(state.accounts[0].quota) }
    assert.equal(path, '/checkin/settings')
    state.autoCheckin = JSON.parse(options.body).enabled
    state.accounts[0].quota.available = 77
    state.accounts[1].quota.available = 99
    return structuredClone(state)
  }, null, (ui) => ({ type: 'div', props: { children: [ui.SettingsPage(), ui.ComposerAccountChip({ useProjection: () => ({ next: { provider: 'doubao' } }) })] } }))
  onTestFinished(() => app.unmount()); await app.flush()
  const trigger = () => app.find((node) => node.props?.['aria-haspopup'] === 'dialog')
  assert.match(app.textOf(trigger()), /积分 20/)
  trigger().props.onClick(); await app.flush()
  const popover = () => app.find((node) => node.props?.className === 'dbd-credit-pop')
  assert.ok(popover())
  assert.match(app.textOf(popover()), /主账号.*20.*备用账号.*40/)
  const readsBefore = app.requests.filter((call) => call.path === '/state').length
  await autoCheckinSwitch(app).props.onClick(); await app.flush()
  assert.equal(app.requests.filter((call) => call.path === '/state').length, readsBefore + 1, 'the composer should immediately reload through the shared accounts notification')
  assert.match(app.textOf(trigger()), /积分 77/)
  assert.match(app.textOf(popover()), /主账号.*77.*备用账号.*99/)
  assert.match(quotaText(app, 'a'), /积分77/); assert.match(quotaText(app, 'b'), /积分99/)
})

test.each([false, true])('pending automatic check-in preference from %s blocks duplicate events and keeps confirmed state after failure', async (initial) => {
  const state = { ...manualCheckinState(), autoCheckin: initial }
  let finish
  const app = modelPageHarness(state, (path) => {
    assert.equal(path, '/checkin/settings')
    return new Promise((resolve) => { finish = resolve })
  })
  onTestFinished(() => app.unmount()); await app.flush()
  const click = autoCheckinSwitch(app).props.onClick
  const pending = click(); click(); click(); await app.flush()
  assert.equal(app.requests.filter((call) => call.path === '/checkin/settings').length, 1)
  assert.equal(autoCheckinSwitch(app).props.disabled, true)
  assert.equal(autoCheckinSwitch(app).props['aria-busy'], true)
  assert.equal(autoCheckinSwitch(app).props['aria-checked'], initial)
  finish(Response.json({ ok: false, error: '自动签到设置保存失败，请重试。' }, { status: 503 }))
  await pending; await app.flush()
  assert.equal(autoCheckinSwitch(app).props['aria-checked'], initial)
  assert.equal(Boolean(autoCheckinSwitch(app).props.disabled), false)
  assert.match(app.text, /自动签到设置保存失败/)
})

test.each(['starting', 'waiting', 'no-accounts'])('automatic check-in is disabled during %s and cannot be triggered by a stale event', async (condition) => {
  const state = { ...manualCheckinState(), ...(condition === 'no-accounts' ? { accounts: [], activeAccountId: null } : { login: { state: condition } }) }
  const app = modelPageHarness(state)
  onTestFinished(() => app.unmount()); await app.flush()
  assert.equal(autoCheckinSwitch(app).props.disabled, true)
  await autoCheckinSwitch(app).props.onClick(); await app.flush()
  assert.equal(app.requests.some((call) => call.path.startsWith('/checkin')), false)
})

test('account auto-switch defaults off for old state responses and stays independent from the model filter', async () => {
  const state = manualCheckinState()
  delete state.autoSwitch
  delete state.accountPoolIds
  const app = modelPageHarness(state)
  onTestFinished(() => app.unmount()); await app.flush()
  assert.equal(accountAutoSwitch(app).props['aria-checked'], false)
  assert.equal(Boolean(accountAutoSwitch(app).props.disabled), false)
  await app.clickTab('模型')
  selectModelFilter(app, '已启用'); await app.flush()
  const modelFilter = app.find((node) => node.props?.role === 'switch' && node.props?.['aria-label'] === '仅显示已启用模型')
  assert.equal(modelFilter.props['aria-checked'], true)
  await app.clickTab('账号')
  assert.equal(accountAutoSwitch(app).props['aria-checked'], false)
  assert.equal(app.requests.some((call) => call.path === '/accounts/auto-switch' || call.path.startsWith('/checkin')), false)
})

test('account auto-switch posts explicit booleans, follows confirmed state and survives remount after enabling and disabling', async () => {
  const state = manualCheckinState()
  const reply = (path, options) => {
    assert.equal(path, '/accounts/auto-switch')
    const body = JSON.parse(options.body)
    assert.equal(typeof body.enabled, 'boolean')
    state.autoSwitch = body.enabled
    if (body.enabled && !state.accountPoolIds.length) state.accountPoolIds = [state.activeAccountId]
    return structuredClone(state)
  }
  const app = modelPageHarness(state, reply)
  onTestFinished(() => app.unmount()); await app.flush()
  assert.equal(accountAutoSwitch(app).props['aria-checked'], false)
  await accountAutoSwitch(app).props.onClick(); await app.flush()
  assert.equal(state.autoSwitch, true)
  assert.equal(accountAutoSwitch(app).props['aria-checked'], true)
  assert.match(app.textOf(app.find((node) => /(?:^| )dbd-flash(?: |$)/.test(node.props?.className || ''))), /已开启自动切换/)
  const restored = modelPageHarness(state, reply)
  onTestFinished(() => restored.unmount()); await restored.flush()
  assert.equal(accountAutoSwitch(restored).props['aria-checked'], true)
  await accountAutoSwitch(restored).props.onClick(); await restored.flush()
  assert.equal(state.autoSwitch, false)
  assert.equal(accountAutoSwitch(restored).props['aria-checked'], false)
  assert.match(restored.textOf(restored.find((node) => /(?:^| )dbd-flash(?: |$)/.test(node.props?.className || ''))), /已关闭自动切换/)
  const reopened = modelPageHarness(state, reply)
  onTestFinished(() => reopened.unmount()); await reopened.flush()
  assert.equal(accountAutoSwitch(reopened).props['aria-checked'], false)
  assert.deepEqual(app.requests.filter((call) => call.path === '/accounts/auto-switch').map((call) => JSON.parse(call.options.body)), [{ enabled: true }])
  assert.deepEqual(restored.requests.filter((call) => call.path === '/accounts/auto-switch').map((call) => JSON.parse(call.options.body)), [{ enabled: false }])
  for (const instance of [app, restored, reopened]) {
    assert.equal(instance.confirmations.length, 0)
    assert.equal(instance.requests.some((call) => call.path.startsWith('/checkin')), false, 'account switching settings must not trigger automatic check-in')
  }
})

test('an earlier failed login in a full state snapshot cannot mask a confirmed setting change', async () => {
  const state = { ...manualCheckinState(), login: { state: 'error', message: '上次登录已过期。' } }
  const app = modelPageHarness(state, path => {
    if (path === '/accounts/check') return { ok: true, checks: [] }
    assert.equal(path, '/accounts/auto-switch')
    state.autoSwitch = true
    state.accountPoolIds = ['a']
    return structuredClone(state)
  })
  onTestFinished(() => app.unmount()); await app.flush()
  await accountAutoSwitch(app).props.onClick(); await app.flush()
  assert.equal(accountAutoSwitch(app).props['aria-checked'], true)
  assert.match(app.text, /已开启自动切换/)
  assert.match(app.text, /上次登录已过期/)
  assert.equal(app.requests.filter(call => call.path === '/accounts/auto-switch').length, 1)
})

test.each([false, true])('pending account auto-switch from %s blocks duplicate events and a failure preserves the last confirmed state', async (initial) => {
  const state = { ...manualCheckinState(), autoSwitch: initial, accountPoolIds: initial ? ['a'] : [] }
  let finish
  const app = modelPageHarness(state, (path) => {
    assert.equal(path, '/accounts/auto-switch')
    return new Promise((resolve) => { finish = resolve })
  })
  onTestFinished(() => app.unmount()); await app.flush()
  const trigger = accountAutoSwitch(app).props.onClick
  const pending = trigger(); trigger(); trigger(); await app.flush()
  assert.equal(app.requests.filter((call) => call.path === '/accounts/auto-switch').length, 1)
  assert.equal(accountAutoSwitch(app).props.disabled, true)
  assert.equal(accountAutoSwitch(app).props['aria-checked'], initial, 'pending state must not pretend an unsaved server preference succeeded')
  finish(Response.json({ ok: false, error: '自动切换设置保存失败，请重试。' }, { status: 503 }))
  await pending; await app.flush()
  assert.equal(state.autoSwitch, initial)
  assert.equal(accountAutoSwitch(app).props['aria-checked'], initial)
  assert.equal(Boolean(accountAutoSwitch(app).props.disabled), false)
  assert.match(app.text, /自动切换设置保存失败/)
  assert.equal(app.requests.some((call) => call.path.startsWith('/checkin')), false)
})

test.each(['starting', 'waiting'])('account auto-switch is unavailable while browser login is %s', async (loginState) => {
  const app = modelPageHarness({ ...manualCheckinState(), login: { state: loginState } })
  onTestFinished(() => app.unmount()); await app.flush()
  assert.equal(accountAutoSwitch(app).props.disabled, true)
  assert.equal(app.requests.some((call) => call.path === '/accounts/auto-switch' || call.path.startsWith('/checkin')), false)
})

function accountPoolMember(app, label) {
  const control = app.find((node) => node.type === 'input' && node.props?.type === 'checkbox' && node.props?.['aria-label'] === `将${label}加入自动切换账号池`)
  assert.ok(control, `the enabled account pool must expose membership for ${label}`)
  return control
}

test.each([false, true])('account auto-switch is disabled without saved accounts even when the stored setting is %s', async (autoSwitch) => {
  const app = modelPageHarness({ ...workState(), autoSwitch })
  onTestFinished(() => app.unmount()); await app.flush()
  assert.equal(accountAutoSwitch(app).props.disabled, true)
  assert.equal(app.requests.some((call) => call.path === '/accounts/auto-switch'), false)
})

test('account pool membership starts with the current account, retains explicit choices across toggles and leaves new accounts outside the pool', async () => {
  const state = manualCheckinState()
  const app = modelPageHarness(state, (path, options) => {
    assert.equal(path, '/accounts/auto-switch')
    const body = JSON.parse(options.body)
    if ('enabled' in body) {
      state.autoSwitch = body.enabled
      if (body.enabled && !state.accountPoolIds.length) state.accountPoolIds = [state.activeAccountId]
    }
    if ('accountIds' in body) state.accountPoolIds = [...body.accountIds]
    return structuredClone(state)
  })
  onTestFinished(() => app.unmount()); await app.flush()
  assert.equal(app.find((node) => node.props?.['aria-label'] === '将主账号加入自动切换账号池'), undefined)
  await accountAutoSwitch(app).props.onClick(); await app.flush()
  assert.deepEqual(state.accountPoolIds, ['a'])
  assert.equal(accountPoolMember(app, '主账号').props.checked, true)
  assert.equal(accountPoolMember(app, '主账号').props.disabled, true, 'the only selected member must be locked')
  assert.equal(accountPoolMember(app, '备用账号').props.checked, false)
  assert.equal(Boolean(accountPoolMember(app, '备用账号').props.disabled), false)
  await accountPoolMember(app, '备用账号').props.onChange({ target: { checked: true } }); await app.flush()
  assert.deepEqual(state.accountPoolIds, ['a', 'b'])
  assert.match(app.textOf(app.find((node) => /(?:^| )dbd-flash(?: |$)/.test(node.props?.className || ''))), /备用账号 已加入/)
  assert.equal(Boolean(accountPoolMember(app, '主账号').props.disabled), false)
  assert.equal(Boolean(accountPoolMember(app, '备用账号').props.disabled), false)
  await accountPoolMember(app, '主账号').props.onChange({ target: { checked: false } }); await app.flush()
  assert.deepEqual(state.accountPoolIds, ['b'])
  assert.match(app.textOf(app.find((node) => /(?:^| )dbd-flash(?: |$)/.test(node.props?.className || ''))), /主账号 已移出/)
  assert.equal(accountPoolMember(app, '备用账号').props.disabled, true)
  assert.equal(state.activeAccountId, 'a', 'editing the automatic pool must not replace the manually selected account')
  await accountAutoSwitch(app).props.onClick(); await app.flush()
  assert.equal(app.find((node) => node.props?.['aria-label'] === '将主账号加入自动切换账号池'), undefined)
  await accountAutoSwitch(app).props.onClick(); await app.flush()
  assert.deepEqual(state.accountPoolIds, ['b'])
  assert.equal(accountPoolMember(app, '主账号').props.checked, false)
  assert.equal(accountPoolMember(app, '备用账号').props.checked, true)
  state.accounts.push({ id: 'c', label: '新账号', quota: { available: 60, windows: [] } })
  const poll = [...app.timers.values()].find((timer) => timer.ms === 60_000)
  await poll.fn(); await app.flush()
  assert.equal(accountPoolMember(app, '新账号').props.checked, false, 'new accounts must require explicit membership')
  assert.match(app.textOf(app.find((node) => /(?:^| )dbd-flash(?: |$)/.test(node.props?.className || ''))), /已开启自动切换/)
  assert.deepEqual(state.accountPoolIds, ['b'])
  assert.deepEqual(app.requests.filter((call) => call.path === '/accounts/auto-switch').map((call) => JSON.parse(call.options.body)), [
    { enabled: true }, { accountIds: ['a', 'b'] }, { accountIds: ['b'] }, { enabled: false }, { enabled: true },
  ])
  assert.equal(app.confirmations.length, 0)
  assert.equal(app.requests.some((call) => call.path.startsWith('/checkin')), false)
})

test('pending account pool edits lock duplicate submissions and failed saves keep the confirmed selection', async () => {
  const state = { ...manualCheckinState(), autoSwitch: true, accountPoolIds: ['a'] }
  let finish
  const app = modelPageHarness(state, (path) => {
    assert.equal(path, '/accounts/auto-switch')
    return new Promise((resolve) => { finish = resolve })
  })
  onTestFinished(() => app.unmount()); await app.flush()
  const change = accountPoolMember(app, '备用账号').props.onChange
  const pending = change({ target: { checked: true } })
  change({ target: { checked: true } }); change({ target: { checked: true } }); await app.flush()
  assert.equal(app.requests.filter((call) => call.path === '/accounts/auto-switch').length, 1)
  assert.equal(accountPoolMember(app, '备用账号').props.disabled, true)
  assert.equal(accountPoolMember(app, '备用账号').props.checked, false)
  assert.equal(accountAutoSwitch(app).props.disabled, true)
  finish(Response.json({ ok: false, error: '账号池成员保存失败，请重试。' }, { status: 503 }))
  await pending; await app.flush()
  assert.deepEqual(state.accountPoolIds, ['a'])
  assert.equal(accountPoolMember(app, '主账号').props.checked, true)
  assert.equal(accountPoolMember(app, '主账号').props.disabled, true)
  assert.equal(accountPoolMember(app, '备用账号').props.checked, false)
  assert.equal(Boolean(accountPoolMember(app, '备用账号').props.disabled), false)
  assert.equal(accountAutoSwitch(app).props['aria-checked'], true)
  assert.match(app.text, /账号池成员保存失败/)
  assert.equal(app.requests.some((call) => call.path.startsWith('/checkin')), false)
})

test('account checks and explicit check-in still cover every account while only a subset joins automatic switching', async () => {
  const state = { ...manualCheckinState(), autoSwitch: true, accountPoolIds: ['a'] }
  let checks = 0
  const app = modelPageHarness(state, (path, options) => {
    assert.deepEqual(JSON.parse(options.body), path === '/accounts/check' && checks++ === 0 ? { automatic: true } : {}, 'all-account actions must not be scoped to pool member ids')
    if (path === '/accounts/check') return { ok: true, checks: state.accounts.map((account) => ({ id: account.id, health: { state: 'available' } })) }
    if (path === '/checkin/all') return { ...structuredClone(state), results: state.accounts.map((account) => ({ ok: true, accountId: account.id, checkin: { status: 'success', reward: 20 } })), errors: {} }
    throw new Error(path)
  })
  onTestFinished(() => app.unmount()); await app.flush()
  await app.button('检查全部账号').props.onClick(); await app.flush()
  await checkinButton(app).props.onClick(); await app.flush()
  assert.deepEqual(state.accountPoolIds, ['a'])
  assert.match(app.text, /新增领取 2 个/)
  assert.equal(app.requests.filter((call) => call.path === '/accounts/check').length, 2)
  assert.equal(app.requests.filter((call) => call.path === '/checkin/all').length, 1)
  assert.equal(app.requests.some((call) => call.path === '/checkin/settings' || call.path === '/checkin'), false)
})

test('account pool follows the approved two-line rows and expandable balances while keeping real account hints', async () => {
  const state = manualCheckinState()
  state.accounts[0].sessionHint = 'Cookie 已保存 · …a123'
  const app = pageHarness(async (path) => {
    if (path === '/state') return structuredClone(state)
    if (path === '/quota') return { accountId: state.activeAccountId, quota: structuredClone(state.accounts[0].quota) }
    throw new Error(path)
  })
  onTestFinished(() => app.unmount())
  await app.flush()
  assert.ok(app.find((node) => node.type === 'h2' && app.textOf(node) === '账号池'))
  for (const account of state.accounts) {
    const row = app.find((node) => node.type === 'article' && node.props?.className === 'dbd-account' && node.props['data-account-id'] === account.id)
    assert.ok(row)
    for (const className of ['dbd-pool-identity', 'dbd-pool-probe', 'dbd-pool-checkin dbd-checkin-row', 'dbd-actions dbd-pool-actions']) {
      assert.ok(row.props.children.some((node) => node?.props?.className === className), `account ${account.id} must retain ${className}`)
    }
    assert.ok(app.find((node) => node.props?.['aria-label'] === `修改名称 ${account.label}`))
    assert.ok(accountSwitchButton(app, account.label))
    assert.match(quotaText(app, account.id), /积分/)
  }
  assert.match(app.text, /Cookie 已保存 · …a123/)
  assert.equal(app.find((node) => /^导出账号 /.test(node.props?.['aria-label'] || '')), undefined)
  assert.ok(app.button('添加账号')); assert.ok(app.button('导入')); assert.ok(app.button('导出全部'))
  assert.doesNotMatch(app.text, /DEMO…|每日自动签到/)
})

function accountDownloadEnvironment() {
  const blobs = [], urls = [], revoked = [], clicks = [], anchors = [], deferred = []
  const document = {
    body: { appendChild: (anchor) => { anchor.attached = true; return anchor }, removeChild: (anchor) => { anchor.attached = false; return anchor } },
    createElement: (tag) => {
      assert.equal(tag, 'a')
      const anchor = { style: {}, href: '', download: '', attached: false,
        setAttribute(name, value) { this[name] = value },
        click() { clicks.push({ href: this.href, download: this.download }) },
        remove() { this.attached = false },
      }
      anchors.push(anchor)
      return anchor
    },
  }
  const objectURLs = {
    createObjectURL(blob) { assert.ok(blob instanceof Blob); blobs.push(blob); const url = `blob:fixture-accounts-${blobs.length}`; urls.push(url); return url },
    revokeObjectURL(url) { revoked.push(url) },
  }
  return { blobs, urls, revoked, clicks, anchors,
    options: { document, Blob, URL: objectURLs, setTimeout: (fn) => { deferred.push(fn); return deferred.length } },
    flush() { while (deferred.length) deferred.shift()() },
  }
}
async function flushAccountDownloads(app, environment) {
  await app.flush()
  environment.flush()
  for (const [id, timer] of [...app.timers]) if (timer.ms <= 1000) { app.timers.delete(id); await timer.fn() }
  await app.flush()
}
function accountBackupInput(app) {
  const input = app.find((node) => node.type === 'input' && node.props?.type === 'file')
  assert.ok(input, 'the account page must provide a native file chooser')
  assert.equal(input.props['aria-label'], '账号备份文件')
  assert.equal(input.props.accept, '.json,application/json')
  return input
}
function expectImportCounts(text, added, updated, failed) {
  for (const [label, count] of [['新增', added], ['更新', updated], ['失败', failed]]) {
    assert.match(text, new RegExp(`${label}\\s*[:：]?\\s*${count}|${count}\\s*(?:个(?:账号)?)?\\s*${label}`))
  }
}

test('account backup files accept the versioned JSON envelope at the file and account-count limits', async () => {
  const { readAccountBackup, ACCOUNT_BACKUP_MAX_BYTES } = load().exported.__test
  assert.equal(typeof readAccountBackup, 'function')
  assert.equal(ACCOUNT_BACKUP_MAX_BYTES, 2 * 1024 * 1024)
  for (const count of [1, 50]) {
    const backup = accountBackupFixture(count)
    const parsed = await readAccountBackup(accountBackupFile(backup))
    assert.deepEqual(JSON.parse(JSON.stringify(parsed)), backup)
  }
  const content = JSON.stringify(accountBackupFixture())
  const atLimit = content + ' '.repeat(ACCOUNT_BACKUP_MAX_BYTES - Buffer.byteLength(content))
  const parsed = await readAccountBackup(accountBackupFile(atLimit))
  assert.equal(parsed.accounts.length, 1)
})

test('account backup parsing rejects oversized, malformed, foreign and unsupported files without echoing their contents', async () => {
  const { readAccountBackup, ACCOUNT_BACKUP_MAX_BYTES } = load().exported.__test
  let reads = 0
  await assert.rejects(readAccountBackup({ size: ACCOUNT_BACKUP_MAX_BYTES + 1, text: async () => { reads++; return 'fixture-backup-secret-oversized' } }))
  assert.equal(reads, 0, 'the size limit must be checked before reading the file')
  for (const value of [
    '{"fixture-backup-secret-invalid-json":',
    null,
    [],
    { ...accountBackupFixture(), format: 'other-app.accounts' },
    { ...accountBackupFixture(), version: 2 },
    { ...accountBackupFixture(), version: '1' },
    { ...accountBackupFixture(), accounts: {} },
    accountBackupFixture(0),
    accountBackupFixture(51),
  ]) {
    await assert.rejects(readAccountBackup(accountBackupFile(value)), (error) => {
      assert.equal(typeof error.message, 'string')
      assert.doesNotMatch(error.message, /fixture-backup-secret|sessionid=|fixture-device|other-app/)
      return true
    })
  }
})

test('account import feedback reports added, updated and failed counts with at most three safe failure details', () => {
  const { accountImportFeedback } = load().exported.__test
  const result = accountImportFeedback({ added: 2, updated: 1, failed: 4, backup: accountBackupFixture(), results: [
    { index: 0, label: '导入成功', ok: true },
    ...Array.from({ length: 4 }, (_, index) => ({ index: index + 1, label: `失效账号 ${index + 1}`, ok: false, error: `safe-error-${index + 1}`, code: 'SESSION_EXPIRED' })),
  ] })
  assert.equal(result.error, true)
  expectImportCounts(result.text, 2, 1, 4)
  for (const index of [1, 2, 3]) assert.ok(result.text.includes(`safe-error-${index}`))
  assert.doesNotMatch(result.text, /safe-error-4|fixture-backup-secret|sessionid=|fixture-device/)
  const success = accountImportFeedback({ added: 1, updated: 0, failed: 0, results: [{ index: 0, label: '新账号', ok: true }] })
  assert.equal(success.error, false)
  expectImportCounts(success.text, 1, 0, 0)
})

test('account backups download as JSON blobs and release their temporary URL and anchor', async () => {
  const environment = accountDownloadEnvironment()
  const { downloadAccountBackup } = load(undefined, environment.options).exported.__test
  const backup = accountBackupFixture(2)
  await downloadAccountBackup(backup)
  environment.flush()
  assert.equal(environment.blobs.length, 1)
  assert.match(environment.blobs[0].type, /^application\/json/)
  assert.deepEqual(JSON.parse(await environment.blobs[0].text()), backup)
  assert.equal(environment.clicks.length, 1)
  assert.equal(environment.clicks[0].href, environment.urls[0])
  assert.match(environment.clicks[0].download, /\.json$/)
  assert.doesNotMatch(environment.clicks[0].download, /fixture-backup-secret|sessionid=/)
  assert.deepEqual(environment.revoked, environment.urls)
  assert.ok(environment.anchors.every((anchor) => !anchor.attached))
})

test('account import opens the native file chooser synchronously and cancellation needs no modal or request', async () => {
  const app = modelPageHarness(loggedInModels([]))
  onTestFinished(() => app.unmount())
  await app.flush()
  const input = accountBackupInput(app)
  let opened = 0
  input.props.ref.current = { click() { opened++ } }
  app.button('导入').props.onClick()
  assert.equal(opened, 1, 'the native chooser must open within the button click gesture')
  assert.equal(load().exported.__test.AccountImportForm, undefined)
  assert.equal(app.find((node) => node.type?.name === 'Modal' || node.props?.role === 'dialog'), undefined)
  assert.equal(app.button('开始导入'), undefined)
  assert.equal(app.find((node) => node.type === 'textarea'), undefined)
  const target = { files: [], value: '' }
  await input.props.onChange({ target, currentTarget: target }); await app.flush()
  assert.equal(app.requests.some((call) => call.path === '/accounts/import-file'), false)
  assert.equal(app.find((node) => node.props?.role === 'alert'), undefined)
  assert.equal(app.confirmations.length, 0)
  assert.equal(!!app.button('导入').props.disabled, false)
})

test('backup selection validates immediately, shows safe errors and allows the same file to retry after a service failure', async () => {
  const state = loggedInModels([])
  let attempts = 0
  const app = modelPageHarness(state, (path) => {
    assert.equal(path, '/accounts/import-file')
    if (++attempts === 1) return Response.json({ ok: false, error: '导入服务暂不可用，请重试。' }, { status: 503 })
    return { ...structuredClone(state), added: 1, updated: 0, failed: 0, results: [{ index: 0, label: '备份账号 1', ok: true }] }
  })
  onTestFinished(() => app.unmount())
  await app.flush()
  for (const file of [
    accountBackupFile('{"fixture-backup-secret-invalid-json":'),
    accountBackupFile(accountBackupFixture(), { text: async () => { throw new Error('fixture-backup-secret-file-read') } }),
    accountBackupFile(accountBackupFixture(), { size: 2 * 1024 * 1024 + 1 }),
  ]) {
    const target = { files: [file], value: file.name }
    await accountBackupInput(app).props.onChange({ target, currentTarget: target }); await app.flush()
    assert.equal(target.value, '', 'invalid selections must also allow choosing the same file again')
    assert.match(app.textOf(app.find((node) => node.props?.role === 'alert')), /JSON|格式|备份|读取失败/)
    assert.doesNotMatch(app.text, /fixture-backup-secret|sessionid=|fixture-device/)
    assert.equal(attempts, 0, 'invalid local files must not be posted')
    assert.equal(!!app.button('导入').props.disabled, false)
  }
  const backup = accountBackupFixture(), file = accountBackupFile(backup)
  const target = { files: [file], value: file.name }
  await accountBackupInput(app).props.onChange({ target, currentTarget: target }); await app.flush()
  assert.equal(target.value, '')
  assert.equal(attempts, 1)
  assert.match(app.textOf(app.find((node) => node.props?.role === 'alert')), /导入服务暂不可用/)
  assert.equal(!!app.button('导入').props.disabled, false)
  target.value = file.name
  await accountBackupInput(app).props.onChange({ target, currentTarget: target }); await app.flush()
  assert.equal(target.value, '')
  assert.equal(attempts, 2, 'selecting the same file again must perform one new import attempt')
  assert.equal(app.find((node) => node.props?.role === 'alert'), undefined)
  expectImportCounts(app.text, 1, 0, 0)
  assert.deepEqual(app.requests.filter((call) => call.path === '/accounts/import-file').map((call) => JSON.parse(call.options.body)), [{ backup }, { backup }])
  assert.doesNotMatch(app.text, /fixture-backup-secret|sessionid=|fixture-device/)
  assert.equal(app.confirmations.length, 0)
})

test('automatic account import locks file reading and posting, reports partial failures and preserves model drafts', async () => {
  const state = loggedInModels([{ ...model }])
  let finishRead, finish, reads = 0, opened = 0
  const app = modelPageHarness(state, (path) => {
    assert.equal(path, '/accounts/import-file')
    return new Promise((resolve) => { finish = resolve })
  })
  onTestFinished(() => app.unmount())
  await app.flush(); await app.clickTab('模型')
  app.find((node) => node.props?.['aria-label'] === '启用 Example').props.onChange({ target: { checked: false } }); await app.flush()
  await app.clickTab('账号')
  const backup = accountBackupFixture(3)
  const file = accountBackupFile(backup, { text: () => { reads++; return new Promise((resolve) => { finishRead = resolve }) } })
  const input = accountBackupInput(app), open = app.button('导入').props.onClick
  input.props.ref.current = { click() { opened++ } }
  const target = { files: [file], value: file.name }
  const importing = input.props.onChange({ target, currentTarget: target })
  assert.equal(target.value, '', 'the native input must reset before asynchronous reading finishes')
  input.props.onChange({ target: { files: [file], value: file.name } })
  open(); await app.flush()
  assert.equal(reads, 1, 'the busy lock must cover file parsing before the POST starts')
  assert.equal(opened, 0, 'a pending read must prevent opening a second chooser')
  assert.equal(app.requests.filter((call) => call.path === '/accounts/import-file').length, 0)
  assert.equal(app.button('导入').props.busy, true)
  assert.equal(app.button('导入').props['aria-busy'], true)
  assert.equal(app.button('导入').props.disabled, true)
  finishRead(JSON.stringify(backup)); await app.flush()
  const requests = app.requests.filter((call) => call.path === '/accounts/import-file')
  assert.equal(requests.length, 1)
  assert.equal(requests[0].options.method, 'POST')
  assert.deepEqual(JSON.parse(requests[0].options.body), { backup })
  input.props.onChange({ target: { files: [file], value: file.name } })
  open(); await app.flush()
  assert.equal(reads, 1, 'the busy lock must remain active until the service responds')
  assert.equal(opened, 0)
  assert.equal(app.requests.filter((call) => call.path === '/accounts/import-file').length, 1)
  state.accounts.push({ id: 'b', label: '已导入账号', source: 'import' })
  finish({ ...structuredClone(state), added: 1, updated: 1, failed: 1, results: [
    { index: 0, label: '已导入账号', ok: true },
    { index: 1, label: '主账号', ok: true },
    { index: 2, label: '失效账号', ok: false, error: '请重新登录。', code: 'SESSION_EXPIRED' },
  ] })
  await importing; await app.flush()
  assert.equal(app.find((node) => node.type?.name === 'Modal' || node.props?.role === 'dialog'), undefined)
  assert.match(app.text, /已导入账号/)
  expectImportCounts(app.text, 1, 1, 1)
  assert.match(app.text, /失效账号|请重新登录/)
  assert.doesNotMatch(app.text, /fixture-backup-secret|sessionid=|fixture-device/)
  assert.equal(app.requests.filter((call) => call.path === '/state').length, 1, 'the successful import response is authoritative and must not depend on a second GET')
  assert.equal(!!app.button('导入').props.disabled, false)
  assert.equal(!!app.button('导入').props.busy, false)
  assert.equal(app.confirmations.length, 0)
  assert.equal(state.activeAccountId, 'a')
  await app.clickTab('模型')
  assert.equal(app.find((node) => node.props?.['aria-label'] === '启用 Example').props.checked, false)
  assert.equal(state.models[0].enabled, true)
  assert.equal(app.requests.some((call) => call.path === '/models/save'), false)
})

test('unmounting while a backup is being read prevents a late automatic import request', async () => {
  const app = modelPageHarness(loggedInModels([{ ...model }]))
  await app.flush()
  let finishRead
  const backup = accountBackupFixture()
  const file = accountBackupFile(backup, { text: () => new Promise((resolve) => { finishRead = resolve }) })
  const target = { files: [file], value: file.name }
  const importing = accountBackupInput(app).props.onChange({ target, currentTarget: target })
  assert.equal(target.value, '')
  assert.equal(typeof finishRead, 'function')
  app.unmount()
  finishRead(JSON.stringify(backup)); await importing; await app.flush()
  assert.equal(app.requests.filter((call) => call.path === '/accounts/import-file').length, 0)
})

test.each(['starting', 'waiting'])('an active login (%s) prevents opening or reading an account backup even through a stale event callback', async (loginState) => {
  const state = { ...loggedInModels([]), login: { state: loginState, startedAt: '2026-11-29T01:00:00Z' } }
  const app = modelPageHarness(state)
  onTestFinished(() => app.unmount())
  await app.flush()
  let opened = 0, reads = 0
  const input = accountBackupInput(app)
  input.props.ref.current = { click() { opened++ } }
  assert.equal(app.button('导入').props.disabled, true)
  app.button('导入').props.onClick()
  const file = accountBackupFile(accountBackupFixture(), { text: async () => { reads++; return JSON.stringify(accountBackupFixture()) } })
  const target = { files: [file], value: file.name }
  await input.props.onChange({ target, currentTarget: target }); await app.flush()
  assert.equal(opened, 0)
  assert.equal(reads, 0)
  assert.equal(app.requests.filter((call) => call.path === '/accounts/import-file').length, 0)
})

test('all-account export warns about plaintext credentials before downloading', async () => {
  const environment = accountDownloadEnvironment()
  const app = modelPageHarness(loggedInModels([]), (path) => {
    assert.equal(path, '/accounts/export')
    return { ok: true, backup: accountBackupFixture() }
  }, { ...environment.options, confirm: true })
  onTestFinished(() => app.unmount())
  await app.flush()
  app.button('导出全部').props.onClick(); await flushAccountDownloads(app, environment)
  assert.equal(app.find((node) => /^导出账号 /.test(node.props?.['aria-label'] || '')), undefined, 'account rows do not expose individual export actions')
  assert.equal(app.confirmations.length, 1)
  assert.match(app.confirmations[0], /明文登录凭据|Cookie/)
  assert.equal(app.requests.filter((call) => call.path === '/accounts/export').length, 1)
  assert.equal(environment.blobs.length, 1)
  assert.equal(environment.clicks.length, 1)
})

test('rejecting the plaintext credential warning does not request or download an account backup', async () => {
  const environment = accountDownloadEnvironment()
  const app = modelPageHarness(loggedInModels([]), () => { throw new Error('export should not be requested after confirmation is rejected') }, { ...environment.options, confirm: false })
  onTestFinished(() => app.unmount())
  await app.flush()
  app.button('导出全部').props.onClick(); await app.flush()
  assert.equal(app.confirmations.length, 1)
  assert.match(app.confirmations[0], /明文登录凭据|Cookie/)
  assert.equal(app.requests.filter((call) => call.path === '/accounts/export').length, 0)
  assert.equal(environment.blobs.length, 0)
  assert.equal(!!app.button('导出全部').props.disabled, false)
})

test('all-account export posts the complete scope and downloads a backup without exposing credentials in the page', async () => {
  const environment = accountDownloadEnvironment()
  const state = loggedInModels([{ ...model }])
  state.accounts.push({ id: 'b', label: '备用账号' })
  const backups = []
  const app = modelPageHarness(state, (path, options) => {
    assert.equal(path, '/accounts/export')
    assert.deepEqual(JSON.parse(options.body), {})
    const backup = accountBackupFixture(2)
    backups.push(backup)
    return { ok: true, backup }
  }, environment.options)
  onTestFinished(() => app.unmount())
  await app.flush()
  app.button('导出全部').props.onClick(); await flushAccountDownloads(app, environment)
  const requests = app.requests.filter((call) => call.path === '/accounts/export')
  assert.deepEqual(requests.map((call) => JSON.parse(call.options.body)), [{}])
  assert.ok(requests.every((call) => call.options.method === 'POST'))
  assert.equal(environment.blobs.length, 1)
  assert.equal(environment.clicks.length, 1)
  assert.deepEqual(environment.revoked, environment.urls)
  for (let index = 0; index < backups.length; index++) assert.deepEqual(JSON.parse(await environment.blobs[index].text()), backups[index])
  assert.match(app.text, /主账号/)
  assert.match(app.text, /备用账号/)
  assert.doesNotMatch(app.text, /fixture-backup-secret|sessionid=|fixture-device/)
  await app.clickTab('模型')
  assert.equal(app.find((node) => node.props?.['aria-label'] === '启用 Example').props.checked, true)
})

test('account export is guarded while pending and a later server failure creates no download', async () => {
  const environment = accountDownloadEnvironment()
  let finish, attempts = 0
  const app = modelPageHarness(loggedInModels([]), (path) => {
    assert.equal(path, '/accounts/export')
    if (++attempts === 1) return new Promise((resolve) => { finish = resolve })
    return Response.json({ ok: false, error: '账号不存在或已移除。' }, { status: 404 })
  }, environment.options)
  onTestFinished(() => app.unmount())
  await app.flush()
  const exportAll = app.button('导出全部').props.onClick
  exportAll(); exportAll(); exportAll(); await app.flush()
  assert.equal(attempts, 1)
  assert.equal(app.confirmations.length, 1, 'only the first click prompts while the export is pending')
  assert.match(app.confirmations[0], /明文登录凭据|Cookie/)
  assert.equal(!!app.button('导出全部').props.disabled, true)
  assert.equal(environment.blobs.length, 0)
  finish({ ok: true, backup: accountBackupFixture() }); await flushAccountDownloads(app, environment)
  assert.equal(environment.blobs.length, 1)
  assert.equal(!!app.button('导出全部').props.disabled, false)
  app.button('导出全部').props.onClick(); await flushAccountDownloads(app, environment)
  assert.equal(attempts, 2)
  assert.equal(app.confirmations.length, 2)
  assert.equal(environment.blobs.length, 1, 'a failed export must not download an empty or stale backup')
  assert.deepEqual(environment.revoked, environment.urls)
  assert.match(app.text, /插件接口尚未加载|账号不存在或已移除/)
})

test('an oversized all-account backup exposes a usable single-account recovery download', async () => {
  const environment = accountDownloadEnvironment(), state = loggedInModels([])
  state.accounts.push({ id: 'b', label: '备用账号' })
  const app = modelPageHarness(state, (path, options) => {
    assert.equal(path, '/accounts/export')
    const body = JSON.parse(options.body)
    if (!body.id) return Response.json({ ok: false, code: 'BACKUP_TOO_LARGE', error: '账号备份超过 2 MiB 上限，请逐个导出账号。' }, { status: 413 })
    assert.equal(body.id, 'b')
    return { ok: true, backup: accountBackupFixture() }
  }, environment.options)
  onTestFinished(() => app.unmount()); await app.flush()
  await app.button('导出全部').props.onClick(); await app.flush()
  const selector = app.find(node => node.props?.['aria-label'] === '选择导出账号')
  assert.ok(selector, 'the backup error must offer an actionable recovery path')
  selector.props.onChange({ target: { value: 'b' } }); await app.flush()
  await app.button('导出所选账号').props.onClick(); await flushAccountDownloads(app, environment)
  assert.equal(environment.blobs.length, 1)
  assert.deepEqual(JSON.parse(app.requests.filter(call => call.path === '/accounts/export').at(-1).options.body), { id: 'b' })
  assert.doesNotMatch(app.text, /fixture-backup-secret|sessionid=/)
})

test('single-signer deployments hide unsupported automatic account switching and explain the required desktop account', async () => {
  const state = { ...loggedInModels([]), accountSwitchSupported: false }
  const app = modelPageHarness(state)
  onTestFinished(() => app.unmount()); await app.flush()
  const control = app.find(node => node.props?.['aria-label'] === '账号自动切换')
  assert.equal(control, undefined, 'unsupported automatic account switching is hidden')
  assert.equal(app.find(node => node.props?.['aria-label'] === '将主账号加入自动切换账号池'), undefined)
  assert.match(app.text, /官方客户端.*同一账号|官方客户端.*登录.*账号/)
  assert.ok(app.find(node => node.type === 'h2' && app.textOf(node) === '账号库'))
  assert.match(app.text, /当前连接所选账号：主账号/)
  assert.equal(app.find(node => node.type === 'h2' && app.textOf(node) === '账号池'), undefined)
})

async function desktopSwitchPage(view, activate, flags = {}) {
  const state = { ...manualCheckinState(), accountSwitchSupported: false, desktopAccountSwitchSupported: true, checkinEnabled: false, ...flags }
  for (const account of state.accounts) account.health = { state: 'available', checkedAt: new Date().toISOString() }
  const app = pageHarness(async (path, options) => {
    if (path === '/state') return structuredClone(state)
    if (path === '/quota') return { accountId: state.activeAccountId, quota: structuredClone(state.accounts.find(account => account.id === state.activeAccountId).quota) }
    if (path === '/quotas/refresh') return { ...structuredClone(state), errors: {} }
    if (path === '/accounts/activate') return activate(state, JSON.parse(options.body))
    throw new Error(path)
  }, null, view === 'composer' ? ui => ui.ComposerAccountChip({ useProjection: () => ({ next: { provider: 'doubao' } }) }) : undefined)
  onTestFinished(() => app.unmount())
  await app.flush()
  if (view === 'composer') {
    app.find(node => node.props?.['aria-haspopup'] === 'dialog').props.onClick()
    await app.flush()
  }
  const action = label => app.find(node => node.props?.['aria-label'] === label)
  const requests = () => app.requests.filter(call => call.path === '/accounts/activate').map(call => JSON.parse(call.options.body))
  return { app, action, requests }
}

test.each(['settings', 'composer'])('%s syncs the desktop and the plugin only on explicit selection, including the current account', async view => {
  let finish
  const { app, action, requests } = await desktopSwitchPage(view, (state, body) => new Promise(resolve => {
    finish = () => { state.activeAccountId = body.id; resolve({ ok: true, desktopSynced: true }) }
  }))
  assert.deepEqual(requests(), [])
  assert.match(app.text, view === 'settings' ? /一起切换/ : /同步并切换/)
  assert.match(app.text, /同步到豆包/)
  if (view === 'settings') {
    assert.equal(app.find(node => node.props?.['aria-label'] === '账号自动切换'), undefined)
    assert.equal(app.button('切换'), undefined)
  } else {
    await action('刷新当前账号积分').props.onClick(); await app.flush()
  }
  const target = action(view === 'settings' ? '一起切换至 备用账号' : '同步并切换 — 备用账号')
  const pending = target.props.onClick(); await app.flush()
  assert.equal(action(view === 'settings' ? '一起切换至 备用账号' : '同步并切换 — 备用账号').props['aria-busy'], true)
  assert.equal(action('同步到豆包 — 主账号').props.disabled, true)
  await target.props.onClick()
  assert.deepEqual(requests(), [{ id: 'b', syncDesktop: true }])
  assert.doesNotMatch(app.text, /已同步至/)
  finish(); await pending; await app.flush()
  assert.match(app.text, /插件和豆包已同步至「备用账号」/)
  assert.equal(action('同步到豆包 — 备用账号').props.disabled, false)
  const quotaReads = () => app.requests.filter(call => call.path === '/quota').length
  const before = quotaReads()
  const retry = action('同步到豆包 — 备用账号').props.onClick(); await app.flush()
  assert.deepEqual(requests(), [{ id: 'b', syncDesktop: true }, { id: 'b', syncDesktop: true }])
  finish(); await retry; await app.flush()
  assert.match(app.text, /插件和豆包已同步至「备用账号」/)
  assert.equal(quotaReads(), before + 1)
  assert.equal(app.requests.some(call => call.path === '/accounts/auto-switch'), false)
})

test.each(['settings', 'composer'])('%s never announces success when the active selection changes before the follow-up read', async view => {
  const { app, action } = await desktopSwitchPage(view, () => ({ ok: true, desktopSynced: true }))
  await action(view === 'settings' ? '一起切换至 备用账号' : '同步并切换 — 备用账号').props.onClick(); await app.flush()
  assert.match(app.text, /未确认豆包客户端切换成功/)
  assert.doesNotMatch(app.text, /已同步至/)
  assert.equal(action('同步到豆包 — 主账号').props.disabled, false)
})

test.each(['settings', 'composer'])('%s preserves the selection on desktop failure and does not claim sync after a legacy response', async view => {
  let legacy = false
  const { app, action, requests } = await desktopSwitchPage(view, (state, body) => {
    if (!legacy) return { ok: false, error: '豆包客户端没有该账号，请先在客户端登录。' }
    state.activeAccountId = body.id
    return { ok: true }
  })
  await action(view === 'settings' ? '一起切换至 备用账号' : '同步并切换 — 备用账号').props.onClick(); await app.flush()
  assert.match(app.text, /豆包客户端没有该账号/)
  assert.equal(action('同步到豆包 — 主账号').props.disabled, false)
  assert.deepEqual(requests(), [{ id: 'b', syncDesktop: true }])
  legacy = true
  await action(view === 'settings' ? '一起切换至 备用账号' : '同步并切换 — 备用账号').props.onClick(); await app.flush()
  assert.match(app.text, /未确认豆包客户端切换成功/)
  assert.doesNotMatch(app.text, /已同步至/)
  assert.equal(action('同步到豆包 — 备用账号').props.disabled, false)
})

test.each(['settings', 'composer'])('%s keeps the original local-only activation for preview and non-capable services', async view => {
  for (const flags of [{ desktopAccountSwitchSupported: false }, { desktopAccountSwitchSupported: undefined }, { preview: true }]) {
    const { app, requests } = await desktopSwitchPage(view, (state, body) => {
      state.activeAccountId = body.id
      return { ok: true }
    }, flags)
    assert.doesNotMatch(app.text, /一起切换|同步到豆包/)
  const target = view === 'composer' ? app.find(node => node.props?.['aria-label'] === '切换账号 — 备用账号') : accountSwitchButton(app, '备用账号')
    await target.props.onClick(); await app.flush()
    assert.deepEqual(requests(), [{ id: 'b' }])
  }
})

test.each(['settings', 'composer'])('%s clears a stale mismatch when the current account sync is confirmed and the follow-up read fails', async view => {
  const state = { ...manualCheckinState(), accountSwitchSupported: false, desktopAccountSwitchSupported: true, checkinEnabled: false }
  state.accounts[0].health = { state: 'available', checkedAt: new Date().toISOString() }
  let synced = false
  const app = pageHarness(async path => {
    if (path === '/state') {
      if (synced) throw new Error('refresh failed')
      return structuredClone(state)
    }
    if (path === '/quota') return { ok: false, error: '官方客户端与插件所选账号不一致。' }
    if (path === '/accounts/activate') { synced = true; return { ok: true, desktopSynced: true } }
    throw new Error(path)
  }, null, view === 'composer' ? ui => ui.ComposerAccountChip({ useProjection: () => ({ next: { provider: 'doubao' } }) }) : undefined)
  onTestFinished(() => app.unmount())
  await app.flush()
  if (view === 'composer') {
    app.find(node => node.props?.['aria-haspopup'] === 'dialog').props.onClick(); await app.flush()
  }
  assert.match(app.text, /官方客户端与插件所选账号不一致/)
  await app.find(node => node.props?.['aria-label'] === '同步到豆包 — 主账号').props.onClick(); await app.flush()
  assert.doesNotMatch(app.text, /官方客户端与插件所选账号不一致|刷新失败 · 上次结果/)
  assert.match(app.text, /已同步至「主账号」.*刷新失败/)
})

test('single-signer opening checks ignore an expired backup when the selected account is fresh', async () => {
  const now = Date.parse('2026-12-03T04:00:00.000Z')
  class ClockDate extends Date { static now() { return now } }
  const state = { ...manualCheckinState(), accountSwitchSupported: false }
  state.accounts[0].health = { state: 'available', checkedAt: new Date(now).toISOString() }
  state.accounts[0].checkinCheck = { date: checkinDay(now), checkedAt: new Date(now).toISOString(), status: 'pending' }
  state.accounts[1].health = { state: 'available', checkedAt: new Date(now - 25 * 60 * 60 * 1000).toISOString() }
  state.accounts[1].checkinCheck = { date: checkinDay(now), checkedAt: new Date(now).toISOString(), status: 'pending' }
  const app = modelPageHarness(state, () => { assert.fail('a stale unselected account must not trigger the signer check') }, { Date: ClockDate })
  onTestFinished(() => app.unmount()); await app.flush()
  assert.equal(app.requests.some(call => call.path === '/accounts/check'), false)
})

test('single-signer opening and manual checks target only the selected account', async () => {
  const state = { ...manualCheckinState(), accountSwitchSupported: false, activeAccountId: 'b' }
  delete state.accounts[0].quota
  delete state.accounts[1].quota
  const checkBodies = []
  const app = modelPageHarness(state, (path, options) => {
    assert.equal(path, '/accounts/check')
    checkBodies.push(JSON.parse(options.body))
    return { ok: true, id: 'b', checks: [] }
  })
  onTestFinished(() => app.unmount()); await app.flush()
  assert.deepEqual(checkBodies, [{ automatic: true, id: 'b' }])
  assert.ok(app.button('检查当前账号'))
  assert.equal(app.button('检查全部账号'), undefined)
  assert.ok(app.button('刷新当前账号额度'))
  assert.match(app.text, /账号检查和额度刷新仅查询当前所选账号/)
  assert.match(quotaText(app, 'a'), /先切换到此账号，再点击「刷新当前账号额度」/)
  assert.match(quotaText(app, 'b'), /请点击「刷新当前账号额度」重试/)
  assert.ok(app.find(node => node.props?.className === 'dbd-checkin-pill' && node.props.title === '请先切换到此账号，再点击「检查当前账号」查询今日签到状态'))
  assert.ok(app.find(node => node.props?.className === 'dbd-checkin-pill' && node.props.title === '点击「检查当前账号」查询今日签到状态'))
  assert.match(app.text, /自动检查仅查询当前账号的登录、额度和今日签到状态/)
  await app.button('检查当前账号').props.onClick(); await app.flush()
  assert.deepEqual(checkBodies, [{ automatic: true, id: 'b' }, { id: 'b' }])
})

test('a model-test batch keeps its original account when another view changes the current selection', async () => {
  const state = loggedInModels([{ ...model, id: 'first', name: '第一项' }, { ...model, id: 'second', name: '第二项' }])
  state.accounts.push({ id: 'b', label: '备用账号' })
  state.accountVersions = { a: 'pinned-session-version', b: 'other-session-version' }
  let finishFirst
  const calls = []
  const app = modelPageHarness(state, async (path, options) => {
    assert.equal(path, '/models/test')
    const body = JSON.parse(options.body); calls.push(body)
    if (calls.length === 1) await new Promise(resolve => { finishFirst = resolve })
    return { ok: true, latencyMs: 1, accountId: body.accountId }
  })
  onTestFinished(() => app.unmount()); await app.flush(); await app.clickTab('模型')
  const running = modelBatchButton(app).props.onClick(); await app.flush()
  state.activeAccountId = 'b'
  await [...app.timers.values()].find(timer => timer.ms === 60_000).fn()
  finishFirst(); await running; await app.flush()
  assert.deepEqual(calls, [{ id: 'first', accountId: 'a', accountSessionVersion: 'pinned-session-version' }, { id: 'second', accountId: 'a', accountSessionVersion: 'pinned-session-version' }])
  assert.match(app.text, /2 个通过/)
})

function modelPageHarness(state, reply, options = {}) {
  return pageHarness(async (path, requestOptions) => {
    if (path === '/state') return structuredClone(state)
    if (path === '/quota') return { ok: true, accountId: state.activeAccountId, quota: { windows: [] } }
    if (reply) return reply(path, requestOptions)
    if (path === '/accounts/check') return { ok: true, checks: [] }
    throw new Error(`Unexpected model page request: ${path}`)
  }, null, null, options)
}
function modelBatchButton(app) {
  const button = app.find((node) => node.type?.name === 'Button' && node.props?.className === 'dbd-model-batch-action')
  assert.ok(button, 'expected the batch text-test action')
  return button
}
function modelTestButton(app, name) {
  const button = app.find((node) => node.props?.['aria-label'] === `测试模型 — ${name}`)
  assert.ok(button, `expected a model test button for ${name}`)
  return button
}
function modelTestResult(app, name) {
  const result = app.find((node) => node.props?.['aria-label'] === `测试结果 — ${name}`)
  assert.ok(result, `expected a model test result for ${name}`)
  assert.equal(result.props.role, 'status')
  return app.textOf(result)
}
function modelSaveStatus(app) {
  const status = app.find((node) => node.props?.['aria-label'] === '模型保存状态')
  assert.ok(status, 'the model save bar must expose its own persistent status')
  assert.equal(status.props.role, 'status')
  assert.equal(status.props.className, 'dbd-savebar-text')
  return status
}

const timeoutDefaults = { firstResponseSeconds: 180, idleSeconds: 180, totalMinutes: 30 }
function timeoutField(app, label) {
  const field = app.find(node => node.type === 'input' && node.props['aria-label'] === label)
  assert.equal(field?.props.type, 'number')
  return field.props
}
async function editTimeout(app, label, value) {
  timeoutField(app, label).onChange({ target: { value } })
  await app.flush()
}
function timeoutBackend(state) {
  return (path, options) => {
    assert.equal(path, '/work-timeouts')
    assert.equal(options.method, 'POST')
    const { expected, changes } = JSON.parse(options.body)
    if (Object.keys(changes).some(key => expected[key] !== state.workTimeouts[key] && changes[key] !== state.workTimeouts[key])) {
      return Response.json({ ok: false, error: '本次未保存，草稿已保留。', code: 'WORK_TIMEOUT_CONFLICT' }, { status: 409 })
    }
    Object.assign(state.workTimeouts, changes)
    return structuredClone(state)
  }
}

test('two settings windows merge independent timeout edits and keep both values on screen', async () => {
  const state = { ...workState(), workTimeouts: { ...timeoutDefaults } }
  const backend = timeoutBackend(state)
  const first = modelPageHarness(state, backend), second = modelPageHarness(state, backend)
  onTestFinished(() => { first.unmount(); second.unmount() })
  for (const app of [first, second]) { await app.flush(); await app.clickTab('模型') }
  await editTimeout(first, '首段等待（秒）', '270')
  await editTimeout(second, '空闲超时（秒）', '210')
  for (const app of [first, second]) { await app.button('保存超时设置').props.onClick(); await app.flush() }
  assert.deepEqual(JSON.parse(second.requests.at(-1).options.body), { expected: timeoutDefaults, changes: { idleSeconds: 210 } })
  assert.deepEqual(state.workTimeouts, { firstResponseSeconds: 270, idleSeconds: 210, totalMinutes: 30 })
  assert.equal(timeoutField(second, '首段等待（秒）').value, 270)
  assert.equal(timeoutField(second, '空闲超时（秒）').value, 210)
  assert.equal(second.button('保存超时设置').props.disabled, true)
  assert.match(second.text, /生成超时设置已保存/)
  await editTimeout(second, '空闲超时（秒）', '220')
  assert.doesNotMatch(second.text, /生成超时设置已保存/)
  assert.equal(second.button('保存超时设置').props.disabled, false)
})

test('a conflicting timeout POST refreshes once and keeps unrelated draft fields when adopting the latest value', async () => {
  const state = { ...workState(), workTimeouts: { ...timeoutDefaults } }
  const app = modelPageHarness(state, timeoutBackend(state))
  onTestFinished(() => app.unmount())
  await app.flush(); await app.clickTab('模型')
  await editTimeout(app, '首段等待（秒）', '270')
  await editTimeout(app, '空闲超时（秒）', '210')
  state.workTimeouts.firstResponseSeconds = 300
  await app.button('保存超时设置').props.onClick(); await app.flush()
  assert.match(app.text, /本次未保存，草稿已保留/)
  assert.match(app.text, /首段等待（秒）为 300/)
  assert.equal(timeoutField(app, '首段等待（秒）').value, '270')
  assert.equal(app.button('保存超时设置').props.disabled, true)
  await app.button('保存超时设置').props.onClick()
  assert.deepEqual(app.requests.map(r => r.path), ['/state', '/work-timeouts', '/state'])
  app.button('采用最新值').props.onClick(); await app.flush()
  assert.doesNotMatch(app.text, /本次未保存，草稿已保留/)
  assert.equal(timeoutField(app, '首段等待（秒）').value, 300)
  assert.equal(timeoutField(app, '空闲超时（秒）').value, '210')
  await app.button('保存超时设置').props.onClick(); await app.flush()
  assert.deepEqual(state.workTimeouts, { firstResponseSeconds: 300, idleSeconds: 210, totalMinutes: 30 })
})

test('typing the latest timeout resolves a conflict and subsequent edits preserve unrelated feedback', async () => {
  const state = { ...workState(), workTimeouts: { ...timeoutDefaults }, models: [{ ...model }] }
  const app = modelPageHarness(state, timeoutBackend(state))
  onTestFinished(() => app.unmount())
  await app.flush(); await app.clickTab('模型')
  await editTimeout(app, '空闲超时（秒）', '210')
  state.workTimeouts.idleSeconds = 230
  await app.button('保存超时设置').props.onClick(); await app.flush()
  assert.match(app.text, /本次未保存，草稿已保留/)
  await editTimeout(app, '空闲超时（秒）', '230')
  assert.doesNotMatch(app.text, /本次未保存，草稿已保留|采用最新值|有未保存的修改/)
  assert.equal(app.button('保存超时设置').props.disabled, true)

  app.find(node => node.props?.['aria-label'] === '启用 Example').props.onChange({ target: { checked: false } })
  await app.flush()
  app.button('放弃修改').props.onClick(); await app.flush()
  assert.match(app.text, /未保存的模型修改已放弃/)
  await editTimeout(app, '空闲超时（秒）', '240')
  app.button('恢复默认值').props.onClick(); await app.flush()
  assert.match(app.text, /未保存的模型修改已放弃/)
})

test('a timeout response missing the submitted change cannot confirm the save or discard the draft', async () => {
  const state = { ...workState(), workTimeouts: { ...timeoutDefaults } }
  const app = modelPageHarness(state, () => structuredClone(state))
  onTestFinished(() => app.unmount())
  await app.flush(); await app.clickTab('模型')
  await editTimeout(app, '空闲超时（秒）', '210')
  await app.button('保存超时设置').props.onClick(); await app.flush()
  assert.match(app.text, /未能确认生成超时设置/)
  assert.doesNotMatch(app.text, /操作已完成|生成超时设置已保存/)
  assert.equal(timeoutField(app, '空闲超时（秒）').value, '210')
  assert.equal(app.button('保存超时设置').props.disabled, false)
})

test('generation timeout edits survive background refresh and save independently from model drafts', async () => {
  const state = { ...workState(), workTimeouts: { ...timeoutDefaults }, modelRevision: 1, models: [{ ...model }] }
  const app = modelPageHarness(state, timeoutBackend(state))
  onTestFinished(() => app.unmount())
  await app.flush(); await app.clickTab('模型')
  assert.ok(app.find(node => node.type === 'details' && app.textOf(node).startsWith('生成超时')))
  assert.match(app.text, /新请求生效.*思考内容、正文或图片/)
  assert.equal(app.button('保存超时设置').props.disabled, true)
  app.find(node => node.props?.['aria-label'] === '启用 Example').props.onChange({ target: { checked: false } })
  await editTimeout(app, '空闲超时（秒）', '210')
  await app.clickTab('账号')
  state.workTimeouts = { firstResponseSeconds: 90, idleSeconds: 120, totalMinutes: 45 }
  await [...app.timers.values()].find(timer => timer.ms === 60_000).fn()
  await app.flush(); await app.clickTab('模型')
  assert.equal(timeoutField(app, '首段等待（秒）').value, 90)
  assert.equal(timeoutField(app, '空闲超时（秒）').value, '210')
  assert.equal(timeoutField(app, '单次总时限（分钟）').value, 45)
  assert.match(app.text, /空闲超时（秒）为 120/)
  assert.equal(app.button('保存超时设置').props.disabled, true)
  app.button('保留本地值').props.onClick(); await app.flush()
  assert.equal(app.button('保存超时设置').props.disabled, false)
  await app.button('保存超时设置').props.onClick(); await app.flush()
  assert.deepEqual(state.workTimeouts, { firstResponseSeconds: 90, idleSeconds: 210, totalMinutes: 45 })
  assert.match(app.text, /生成超时设置已保存/)
  assert.equal(app.button('保存超时设置').props.disabled, true)
  assert.equal(app.find(node => node.props?.['aria-label'] === '启用 Example').props.checked, false)
  assert.equal(app.button('保存模型配置').props.disabled, false)
  assert.equal(state.models[0].enabled, true)
  app.button('恢复默认值').props.onClick(); await app.flush()
  assert.doesNotMatch(app.text, /生成超时设置已保存/)
  assert.equal(app.requests.filter(r => r.options.method === 'POST').length, 1)
  await app.button('保存超时设置').props.onClick(); await app.flush()
  assert.deepEqual(state.workTimeouts, timeoutDefaults)
  assert.equal(app.button('恢复默认值').props.disabled, true)
  assert.deepEqual(app.requests.map(r => r.path), ['/state', '/state', '/work-timeouts', '/work-timeouts'])
})

test('generation timeouts reject invalid edits and preserve input on failed save', async () => {
  const state = { ...workState(), workTimeouts: { ...timeoutDefaults } }
  const app = modelPageHarness(state, () => Response.json({ ok: false, error: '无法写入超时设置' }, { status: 500 }))
  onTestFinished(() => app.unmount())
  await app.flush(); await app.clickTab('模型')
  for (const [label, invalid, message] of [
    ['首段等待（秒）', '0', /1–3600/], ['空闲超时（秒）', '3601', /1–3600/],
    ['单次总时限（分钟）', '241', /1–240/], ['首段等待（秒）', '1.5', /整数/],
    ['空闲超时（秒）', '', /整数/], ['单次总时限（分钟）', '2', /不能短于/],
  ]) {
    await editTimeout(app, label, invalid)
    assert.match(app.textOf(app.find(node => node.props?.role === 'alert')), message)
    assert.equal(app.button('保存超时设置').props.disabled, true)
    await app.button('保存超时设置').props.onClick()
    app.button('恢复默认值').props.onClick(); await app.flush()
  }
  assert.equal(app.requests.length, 1)
  await editTimeout(app, '单次总时限（分钟）', '3')
  assert.equal(app.button('保存超时设置').props.disabled, false)
  await app.button('保存超时设置').props.onClick(); await app.flush()
  assert.match(app.text, /无法写入超时设置/)
  assert.equal(timeoutField(app, '单次总时限（分钟）').value, '3')
  assert.equal(app.button('保存超时设置').props.disabled, false)
  await editTimeout(app, '单次总时限（分钟）', '4')
  assert.doesNotMatch(app.text, /无法写入超时设置/)
})

test('two model views preserve a conflicting draft and require a fresh revision before saving again', async () => {
  const state = { ...workState(), modelRevision: 12, models: [{ ...model }] }
  const backend = (path, options) => {
    assert.equal(path, '/models/save')
    const body = JSON.parse(options.body)
    if (body.expectedRevision !== state.modelRevision) return Response.json({ ok: false, code: 'MODEL_CONFIG_CONFLICT', error: '配置已更新' }, { status: 409 })
    state.models = structuredClone(body.models)
    return { ok: true, modelRevision: ++state.modelRevision }
  }
  const first = modelPageHarness(state, backend), second = modelPageHarness(state, backend)
  onTestFinished(() => { first.unmount(); second.unmount() })
  await first.flush(); await second.flush(); await first.clickTab('模型'); await second.clickTab('模型')
  first.find(node => node.props?.['aria-label'] === '启用 Example').props.onChange({ target: { checked: false } })
  second.find(node => node.props?.['aria-label'] === '上下文长度 — Example').props.onChange({ target: { value: '512000' } })
  await first.flush(); await second.flush()
  await first.button('保存模型配置').props.onClick(); await first.flush()
  await second.button('保存模型配置').props.onClick(); await second.flush()
  assert.equal(state.modelRevision, 13)
  assert.equal(state.models[0].enabled, false)
  assert.equal(second.find(node => node.props?.['aria-label'] === '启用 Example').props.checked, true, 'the conflicting local draft remains visible')
  assert.equal(second.find(node => node.props?.['aria-label'] === '上下文长度 — Example').props.value, 512000)
  assert.equal(modelSaveStatus(second).props['data-state'], 'error')
  assert.match(second.textOf(modelSaveStatus(second)), /本次未保存.*草稿已保留.*放弃修改/)
  assert.equal(second.requests.filter(call => call.path === '/models/save').length, 1, 'a conflict cannot trigger an automatic write retry')
  assert.equal(JSON.parse(second.requests.find(call => call.path === '/models/save').options.body).expectedRevision, 12)
  second.button('放弃修改').props.onClick(); await second.flush()
  assert.equal(second.find(node => node.props?.['aria-label'] === '启用 Example').props.checked, false)
  second.find(node => node.props?.['aria-label'] === '上下文长度 — Example').props.onChange({ target: { value: '512000' } }); await second.flush()
  await second.button('保存模型配置').props.onClick(); await second.flush()
  assert.equal(JSON.parse(second.requests.filter(call => call.path === '/models/save').at(-1).options.body).expectedRevision, 13)
  assert.equal(state.models[0].enabled, false, 'reapplying a fresh draft must preserve the other view’s edit')
  assert.equal(state.models[0].contextWindow, 512000)
  assert.equal(state.modelRevision, 14)
})

test('a pending background model refresh cannot advance the version of a draft edited before it arrives', async () => {
  const state = { ...workState(), modelRevision: 5, models: [{ ...model }] }
  let holdRead = false, finishRead
  const app = pageHarness(async (path, options) => {
    if (path === '/state') {
      const snapshot = structuredClone(state)
      if (holdRead) { holdRead = false; return new Promise(resolve => { finishRead = () => resolve(snapshot) }) }
      return snapshot
    }
    assert.equal(path, '/models/save')
    assert.equal(JSON.parse(options.body).expectedRevision, 5)
    return Response.json({ ok: false, code: 'MODEL_CONFIG_CONFLICT', error: '目录已更新' }, { status: 409 })
  })
  onTestFinished(() => app.unmount()); await app.flush(); await app.clickTab('模型')
  state.modelRevision = 6; state.models[0].maxTokens = 4096; holdRead = true
  const refreshing = [...app.timers.values()].find(timer => timer.ms === 60_000).fn(); await app.flush()
  app.find(node => node.props?.['aria-label'] === '上下文长度 — Example').props.onChange({ target: { value: '512000' } })
  finishRead(); await refreshing; await app.flush()
  assert.equal(app.find(node => node.props?.['aria-label'] === '上下文长度 — Example').props.value, 512000)
  await app.button('保存模型配置').props.onClick(); await app.flush()
  assert.equal(modelSaveStatus(app).props['data-state'], 'error')
  assert.equal(app.requests.filter(call => call.path === '/models/save').length, 1)
  app.button('放弃修改').props.onClick(); await app.flush()
  assert.match(app.text, /默认输出 4\.1K/)
})

test('a confirmed model-save revision remains usable when its follow-up state refresh fails', async () => {
  const state = { ...workState(), modelRevision: 20, models: [{ ...model }] }
  const revisions = []
  let failReads = false
  const app = pageHarness(async (path, options) => {
    if (path === '/state') { if (failReads) throw new Error('state read unavailable'); return structuredClone(state) }
    assert.equal(path, '/models/save')
    const body = JSON.parse(options.body); revisions.push(body.expectedRevision)
    assert.equal(body.expectedRevision, state.modelRevision)
    state.models = structuredClone(body.models); failReads = true
    return { ok: true, modelRevision: ++state.modelRevision }
  })
  onTestFinished(() => app.unmount()); await app.flush(); await app.clickTab('模型')
  app.find(node => node.props?.['aria-label'] === '上下文长度 — Example').props.onChange({ target: { value: '512000' } }); await app.flush()
  await app.button('保存模型配置').props.onClick(); await app.flush()
  assert.equal(modelSaveStatus(app).props['data-state'], 'warning')
  app.find(node => node.props?.['aria-label'] === '上下文长度 — Example').props.onChange({ target: { value: '256000' } }); await app.flush()
  await app.button('保存模型配置').props.onClick(); await app.flush()
  assert.deepEqual(revisions, [20, 21])
  assert.equal(state.modelRevision, 22)
})

test.each(['constructor', 'toString', 'hasOwnProperty'])('legal model ID %s never inherits a phantom test result', async (id) => {
  const app = modelPageHarness(loggedInModels([{ ...model, id }]), (path) => {
    assert.equal(path, '/models/test')
    return { ok: true, latencyMs: 7 }
  })
  onTestFinished(() => app.unmount())
  await app.flush(); await app.clickTab('模型')
  assert.equal(app.find((node) => node.props?.['aria-label'] === `测试结果 — ${model.name}`), undefined)
  await modelTestButton(app, model.name).props.onClick(); await app.flush()
  assert.match(modelTestResult(app, model.name), /测试通过.*7 ms/)
})
const modelTestRequests = (app) => app.requests.filter((call) => call.path === '/models/test')
const loggedInModels = (models) => ({ ...workState(), accounts: [{ id: 'a', label: '主账号' }], activeAccountId: 'a', models })

test('each saved model can be tested directly, including disabled models and unknown prices, without changing configuration', async () => {
  const state = loggedInModels([
    { ...model, id: 'high', name: '高倍率模型', badge: '0.2x' },
    { ...model, id: 'disabled', name: '未启用模型', enabled: false },
    { ...model, id: 'free', name: '免费模型', badge: '免费' },
  ])
  const saved = structuredClone(state.models)
  const app = modelPageHarness(state, (path) => {
    assert.equal(path, '/models/test')
    return { ok: true, latencyMs: 123 }
  })
  onTestFinished(() => app.unmount())
  await app.flush(); await app.clickTab('模型')
  assert.ok(modelBatchButton(app))
  assert.equal(app.find((node) => node.type === 'select' && node.props?.['aria-label'] === '测试模型'), undefined)
  for (const savedModel of state.models) {
    const button = modelTestButton(app, savedModel.name)
    assert.equal(!!button.props.disabled, false)
    button.props.onClick(); await app.flush()
    assert.equal(app.confirmations.length, 0, 'individual model tests start without a confirmation dialog')
    assert.match(modelTestResult(app, savedModel.name), /成功|通过/)
    assert.match(modelTestResult(app, savedModel.name), /123/)
  }
  assert.deepEqual(modelTestRequests(app).map((call) => JSON.parse(call.options.body)), [{ id: 'high' }, { id: 'disabled' }, { id: 'free' }])
  assert.ok(modelTestRequests(app).every((call) => call.options.method === 'POST'))
  assert.equal(app.requests.some((call) => call.path === '/models/save' || call.path === '/models/discover'), false)
  assert.deepEqual(state.models, saved)
  assert.equal(app.find((node) => node.props?.['aria-label'] === '启用 未启用模型').props.checked, false)
  assert.equal(!!app.button('保存模型配置').props.disabled, true)
})

test('only the edited or unsaved model loses its individual test action while any draft disables batch testing', async () => {
  const state = loggedInModels([{ ...model, id: 'edited', name: '修改中' }, { ...model, id: 'saved', name: '已保存' }])
  const app = modelPageHarness(state, (path) => {
    assert.equal(path, '/models/test')
    return { ok: true, latencyMs: 40 }
  })
  onTestFinished(() => app.unmount())
  await app.flush(); await app.clickTab('模型')
  modelTestButton(app, '修改中').props.onClick(); await app.flush()
  assert.match(modelTestResult(app, '修改中'), /成功|通过/)
  const context = () => app.find((node) => node.props?.['aria-label'] === '上下文长度 — 修改中')
  context().props.onChange({ target: { value: '81920' } }); await app.flush()
  assert.equal(app.find((node) => node.props?.['aria-label'] === '测试结果 — 修改中'), undefined, 'an edited model must not retain a result for its previous configuration')
  assert.equal(!!modelTestButton(app, '修改中').props.disabled, true)
  assert.equal(!!modelTestButton(app, '已保存').props.disabled, false)
  assert.equal(!!modelBatchButton(app).props.disabled, true)
  modelTestButton(app, '修改中').props.onClick()
  modelBatchButton(app).props.onClick(); await app.flush()
  assert.equal(modelTestRequests(app).length, 1, 'stale callbacks cannot test an unsaved model or start a batch with a draft')
  assert.equal(app.confirmations.length, 0)
  modelTestButton(app, '已保存').props.onClick(); await app.flush()
  assert.deepEqual(modelTestRequests(app).map((call) => JSON.parse(call.options.body)), [{ id: 'edited' }, { id: 'saved' }])
  assert.equal(context().props.value, 81920, 'testing another model must preserve the pending edit')
  assert.equal(state.models[0].contextWindow, 128000)
  assert.equal(app.button('手动添加'), undefined, 'manual model creation is not available')
  assert.equal(!!modelTestButton(app, '已保存').props.disabled, false)
  assert.equal(!!modelBatchButton(app).props.disabled, true)
  assert.equal(app.requests.some((call) => call.path === '/models/save'), false)
  assert.deepEqual(state.models.map((entry) => entry.id), ['edited', 'saved'])
})

test.each(['model', 'session'])('background changes to the same %s ID invalidate the affected test results', async change => {
  const state = loggedInModels([{ ...model, id: 'first', name: '第一项' }, { ...model, id: 'second', name: '第二项' }])
  state.accountVersions = { a: 'v1' }
  const app = modelPageHarness(state, path => {
    if (path === '/accounts/check') return { ok: true, checks: [] }
    assert.equal(path, '/models/test')
    return { ok: true, latencyMs: 5, accountId: 'a', accountSessionVersion: 'v1' }
  })
  onTestFinished(() => app.unmount()); await app.flush(); await app.clickTab('模型')
  await modelBatchButton(app).props.onClick(); await app.flush()
  assert.match(modelTestResult(app, '第一项'), /测试通过/)
  assert.match(modelTestResult(app, '第二项'), /测试通过/)
  if (change === 'model') state.models[0].modelItemKey = 'replacement'
  else state.accountVersions.a = 'v2'
  await [...app.timers.values()].find(timer => timer.ms === 60_000).fn(); await app.flush()
  assert.equal(Boolean(app.find(node => node.props?.['aria-label'] === '测试结果 — 第一项')), false)
  assert.equal(Boolean(app.find(node => node.props?.['aria-label'] === '测试结果 — 第二项')), change === 'model')
  assert.equal(modelTestRequests(app).length, 2)
})

test('batch testing starts without confirmation, ignores search and filters, preserves saved order, and continues after a failed model', async () => {
  const state = loggedInModels([
    { ...model, id: 'first', name: '第一项', badge: '0.8x' },
    { ...model, id: 'disabled', name: '未启用', enabled: false, badge: '0x' },
    { ...model, id: 'unknown', name: '未知倍率' },
    { ...model, id: 'last', name: '筛选可见', badge: '免费', reasoning: true },
  ])
  const saved = structuredClone(state.models)
  const pending = []
  let inFlight = 0, maxInFlight = 0
  const app = modelPageHarness(state, (path, options) => {
    assert.equal(path, '/models/test')
    inFlight++; maxInFlight = Math.max(maxInFlight, inFlight)
    return new Promise((resolve) => pending.push({ id: JSON.parse(options.body).id, finish: (result) => { inFlight--; resolve(result) } }))
  })
  onTestFinished(() => app.unmount())
  await app.flush(); await app.clickTab('模型')
  app.find((node) => node.props?.['aria-label'] === '搜索模型名称').props.onChange({ target: { value: '筛选可见' } })
  selectModelFilter(app, '已启用')
  await app.flush()
  assert.equal(app.find((node) => node.props?.['aria-label'] === '测试模型 — 第一项'), undefined)
  const action = modelBatchButton(app).props.onClick
  action(); action(); await app.flush()
  assert.equal(app.confirmations.length, 0, 'batch model tests must not open a confirmation dialog')
  assert.deepEqual(pending.map((entry) => entry.id), ['first'])
  assert.equal(!!modelTestButton(app, '筛选可见').props.disabled, true)
  const progress = app.find((node) => node.type?.name === 'Button' && /^停止后续测试 \d+\/\d+$/.test(app.textOf(node)))
  assert.ok(progress, 'batch testing must expose its progress in the top action')
  assert.equal(!!progress.props.disabled, false, 'the visible batch control remains available so the user can stop after the current request')
  pending[0].finish({ ok: true, latencyMs: 101 }); await app.flush()
  assert.deepEqual(pending.map((entry) => entry.id), ['first', 'unknown'])
  pending[1].finish(new Response(JSON.stringify({ ok: false, error: '该模型暂不可用' }), { status: 503, headers: { 'content-type': 'application/json' } })); await app.flush()
  assert.deepEqual(pending.map((entry) => entry.id), ['first', 'unknown', 'last'])
  pending[2].finish({ ok: true, latencyMs: 303 }); await app.flush()
  assert.equal(maxInFlight, 1, 'batch requests must be serial')
  assert.equal(app.confirmations.length, 0)
  assert.match(app.text, /(?:2\s*(?:个)?(?:模型)?\s*(?:成功|通过)|(?:成功|通过)\s*[:：]?\s*2)/)
  assert.match(app.text, /(?:1\s*(?:个)?(?:模型)?\s*失败|失败\s*[:：]?\s*1)/)
  app.find((node) => node.props?.['aria-label'] === '搜索模型名称').props.onChange({ target: { value: '' } })
  selectModelFilter(app, '全部模型'); await app.flush()
  assert.match(modelTestResult(app, '第一项'), /成功|通过/)
  assert.match(modelTestResult(app, '未知倍率'), /该模型暂不可用/)
  assert.match(modelTestResult(app, '筛选可见'), /成功|通过/)
  assert.equal(app.find((node) => node.props?.['aria-label'] === '测试结果 — 未启用'), undefined)
  assert.deepEqual(modelTestRequests(app).map((call) => JSON.parse(call.options.body)), [{ id: 'first' }, { id: 'unknown' }, { id: 'last' }])
  assert.deepEqual(state.models, saved)
  assert.equal(app.requests.some((call) => call.path === '/models/save'), false)
  assert.equal(!!modelBatchButton(app).props.disabled, false)
  assert.equal(!!app.button('保存模型配置').props.disabled, true)
})

test('individual and batch model tests bypass confirm even when a confirmation fallback would decline', async () => {
  const state = loggedInModels([{ ...model }])
  const app = modelPageHarness(state, (path) => {
    assert.equal(path, '/models/test')
    return { ok: true, latencyMs: 35 }
  }, { confirm: false })
  onTestFinished(() => app.unmount())
  await app.flush(); await app.clickTab('模型')
  modelTestButton(app, 'Example').props.onClick()
  assert.equal(modelTestRequests(app).length, 1, 'the individual click must dispatch immediately')
  await app.flush()
  modelBatchButton(app).props.onClick()
  assert.equal(modelTestRequests(app).length, 2, 'the batch click must dispatch immediately')
  await app.flush()
  assert.equal(app.confirmations.length, 0)
  assert.deepEqual(modelTestRequests(app).map((call) => JSON.parse(call.options.body)), [{ id: model.id }, { id: model.id }])
  assert.equal(!!modelTestButton(app, 'Example').props.disabled, false)
  assert.equal(!!modelBatchButton(app).props.disabled, false)
  assert.match(modelTestResult(app, 'Example'), /成功|通过/)
  assert.equal(app.requests.some((call) => call.path === '/models/save'), false)
})

test('model tests require a connected account and batch testing requires at least one enabled saved model', async () => {
  for (const [state, individualDisabled] of [
    [{ ...workState(), models: [{ ...model }] }, true],
    [{ ...loggedInModels([{ ...model }]), activeAccountId: 'missing' }, true],
    [loggedInModels([{ ...model, enabled: false }]), false],
  ]) {
    const app = modelPageHarness(state)
    onTestFinished(() => app.unmount())
    await app.flush(); await app.clickTab('模型')
    assert.equal(!!modelTestButton(app, 'Example').props.disabled, individualDisabled)
    assert.equal(!!modelBatchButton(app).props.disabled, true)
    if (individualDisabled) modelTestButton(app, 'Example').props.onClick()
    modelBatchButton(app).props.onClick(); await app.flush()
    assert.equal(modelTestRequests(app).length, 0, 'disabled actions retain account and enabled-model guards when invoked through stale callbacks')
    assert.equal(app.confirmations.length, 0)
  }
})

test('an individual model test prevents duplicate or batch requests until its result arrives', async () => {
  let finish
  const app = modelPageHarness(loggedInModels([{ ...model }]), (path) => {
    assert.equal(path, '/models/test')
    return new Promise((resolve) => { finish = resolve })
  })
  onTestFinished(() => app.unmount())
  await app.flush(); await app.clickTab('模型')
  const individual = modelTestButton(app, 'Example').props.onClick
  const batch = modelBatchButton(app).props.onClick
  individual(); individual(); batch(); await app.flush()
  assert.equal(modelTestRequests(app).length, 1)
  assert.equal(app.confirmations.length, 0)
  assert.equal(!!modelTestButton(app, 'Example').props.disabled, true)
  assert.equal(!!modelBatchButton(app).props.disabled, true)
  finish({ ok: true, latencyMs: 45 }); await app.flush()
  assert.match(modelTestResult(app, 'Example'), /成功|通过/)
  assert.equal(!!modelTestButton(app, 'Example').props.disabled, false)
  assert.equal(!!modelBatchButton(app).props.disabled, false)
})

test('other pending model actions disable individual and batch tests until they finish', async () => {
  let finish
  const state = loggedInModels([{ ...model }])
  const app = modelPageHarness(state, (path) => {
    assert.equal(path, '/models/discover')
    return new Promise((resolve) => { finish = resolve })
  })
  onTestFinished(() => app.unmount())
  await app.flush(); await app.clickTab('模型')
  app.button('同步在线目录').props.onClick(); await app.flush()
  assert.equal(!!modelTestButton(app, 'Example').props.disabled, true)
  assert.equal(!!modelBatchButton(app).props.disabled, true)
  assert.equal(modelTestRequests(app).length, 0)
  finish({ ok: true, count: 1 }); await app.flush()
  assert.equal(!!modelTestButton(app, 'Example').props.disabled, false)
  assert.equal(!!modelBatchButton(app).props.disabled, false)
})

test('unmounting a batch aborts its current request and never starts the remaining models even if that request later resolves', async () => {
  let finish, signal
  const app = modelPageHarness(loggedInModels([{ ...model, id: 'first' }, { ...model, id: 'second', name: 'Second' }]), (path, options) => {
    assert.equal(path, '/models/test')
    signal = options.signal
    return new Promise((resolve) => { finish = resolve })
  })
  await app.flush(); await app.clickTab('模型')
  modelBatchButton(app).props.onClick(); await app.flush()
  assert.deepEqual(modelTestRequests(app).map((call) => JSON.parse(call.options.body)), [{ id: 'first' }])
  assert.equal(signal?.aborted, false)
  app.unmount()
  assert.equal(signal.aborted, true)
  assert.equal(app.timers.size, 0)
  finish({ ok: true, latencyMs: 999 }); await app.flush()
  assert.equal(modelTestRequests(app).length, 1, 'late completion after disposal must not advance the batch')
})

test('an opening account check followed by a failed state refresh identifies GET state and never repeats the POST', async () => {
  const state = { ...workState(), accounts: [{ id: 'a', label: '主账号' }], activeAccountId: 'a' }
  let checked = false
  const app = pageHarness(async (path) => {
    if (path === '/state' && checked) return new Response('<!doctype html><div>private-response-secret</div>', { headers: { 'content-type': 'text/html' } })
    if (path === '/state') return structuredClone(state)
    if (path === '/quota') return { accountId: 'a', quota: { windows: [] } }
    if (path === '/accounts/check') { checked = true; return { ...structuredClone(state), succeeded: 1, failed: 0, skipped: 0, results: [] } }
    throw new Error(path)
  })
  await app.flush()
  assert.equal(checked, true)
  assert.equal(app.requests.filter((call) => call.path === '/accounts/check').length, 1)
  assert.match(app.text, /插件 API 返回了网页（GET \/plugins\/dsh-doubao-dock\/state；HTTP 200；Content-Type: text\/html）/)
  assert.doesNotMatch(app.text, /检查失败|private-response-secret/)
  assert.equal(app.button('检查全部账号').props.disabled, false)
  assert.equal(app.button('刷新额度').props.disabled, false)
  assert.doesNotMatch(quotaText(app), /读取中/)
  app.unmount()
})

test('a failed opening check releases quota refresh even if the superseded initial quota read is pending', async () => {
  const state = loggedInModels([])
  let finishQuota
  const app = pageHarness(async path => {
    if (path === '/state') return structuredClone(state)
    if (path === '/quota') return new Promise(resolve => { finishQuota = resolve })
    if (path === '/accounts/check') throw new Error('check failed')
    assert.equal(path, '/quotas/refresh')
    state.accounts[0].quota = { available: 42, windows: [] }
    return structuredClone(state)
  })
  onTestFinished(() => app.unmount()); await app.flush()
  assert.equal(app.button('刷新额度').props.disabled, false)
  assert.doesNotMatch(quotaText(app), /读取中/)
  await app.button('刷新额度').props.onClick(); await app.flush()
  finishQuota({ accountId: 'a', quota: { available: 999, windows: [] } }); await app.flush()
  assert.match(quotaText(app), /积分42/)
  assert.doesNotMatch(quotaText(app), /999/)
})

test('successful login polling reloads accounts before disposing its own request', async () => {
  let state = workState()
  const app = pageHarness(async (path, options) => {
    if (path === '/login/start') { state = { ...state, login: { state: 'waiting', startedAt: 'example' } }; return { ok: true, login: state.login } }
    if (path === '/login/status') { state = { ...state, accounts: [{ id: 'a', label: '新登录账号', source: 'browser', sessionHint: '已保存' }], activeAccountId: 'a', models: [{ ...model }], login: { state: 'success' } }; return { ok: true, login: state.login } }
    if (path === '/quota') return { ok: true, accountId: 'a', quota: { windows: [], updatedAt: new Date().toISOString() } }
    if (path === '/state') { await Promise.resolve(); if (options.signal?.aborted) { const error = new Error('aborted'); error.name = 'AbortError'; throw error }; return structuredClone(state) }
    throw new Error(path)
  })
  await app.flush()
  await app.button('添加账号').props.onClick()
  await app.flush()
  assert.equal([...app.timers.values()].filter((timer) => timer.ms === 2000).length, 1)
  await app.tick()
  assert.match(app.text, /新登录账号/)
  assert.equal([...app.timers.values()].filter((timer) => timer.ms === 2000).length, 0)
  assert.doesNotMatch(app.text, /可用积分0/)
  await app.clickTab('模型')
  assert.ok(app.find((node) => node.props?.['aria-label'] === `启用 ${model.name}`), 'login must still load the fresh catalog when there is no model draft')
  assert.equal(app.button('保存模型配置').props.disabled, true)
  app.unmount()
})

test('login polling retries a failed terminal state refresh before reporting success', async () => {
  let state = workState(), failRefresh = false
  const app = pageHarness(async (path) => {
    if (path === '/state') {
      if (failRefresh) { failRefresh = false; throw new Error('temporary state read failure') }
      return structuredClone(state)
    }
    if (path === '/login/start') { state.login = { state: 'waiting', startedAt: 'example' }; return { login: state.login } }
    if (path === '/login/status') {
      if (state.login.state !== 'success') {
        state = { ...state, accounts: [{ id: 'a', label: '新登录账号' }], activeAccountId: 'a', models: [{ ...model }], login: { state: 'success' } }
        failRefresh = true
      }
      return { login: state.login }
    }
    if (path === '/quota') return { accountId: 'a', quota: { windows: [] } }
    throw new Error(path)
  })
  onTestFinished(() => app.unmount())
  await app.flush()
  await app.button('添加账号').props.onClick(); await app.flush()
  await app.tick()
  assert.doesNotMatch(app.text, /豆包账号已连接/)
  assert.ok(app.find((node) => node.type?.name === 'Empty' && node.props.title === '暂时无法读取插件状态'))
  assert.equal([...app.timers.values()].filter((timer) => timer.ms === 2000).length, 1)
  await app.tick()
  assert.match(app.text, /豆包账号已连接/)
  assert.match(app.text, /新登录账号/)
  assert.equal(app.find((node) => node.type?.name === 'Empty' && node.props.title === '暂时无法读取插件状态'), undefined)
  assert.equal([...app.timers.values()].filter((timer) => timer.ms === 2000).length, 0)
  await app.clickTab('模型')
  assert.ok(app.find((node) => node.props?.['aria-label'] === '启用 Example'))
  assert.equal(app.button('保存模型配置').props.disabled, true)
})

test('login start polls without an extra state read or allowing a duplicate start', async () => {
  let state = workState()
  const app = pageHarness(async (path) => {
    if (path === '/state') return structuredClone(state)
    if (path === '/login/start') { state.login = { state: 'waiting', startedAt: 'attempt-one' }; return { login: state.login } }
    if (path === '/login/status') { state = { ...state, accounts: [{ id: 'a', label: '扫码恢复账号' }], activeAccountId: 'a', login: { state: 'success' } }; return { login: state.login } }
    if (path === '/quota') return { accountId: 'a', quota: { windows: [] } }
    throw new Error(path)
  })
  onTestFinished(() => app.unmount()); await app.flush()
  const staleStart = app.button('添加账号').props.onClick
  await staleStart(); await app.flush()
  assert.equal(app.button('添加账号').props.disabled, true)
  assert.ok(app.button('取消登录'))
  await staleStart(); await app.flush()
  assert.equal(app.requests.filter((call) => call.path === '/login/start').length, 1)
  assert.equal(app.requests.filter((call) => call.path === '/state').length, 1, 'start must leave account refresh to terminal polling')
  assert.equal([...app.timers.values()].filter((timer) => timer.ms === 2000).length, 1)
  await app.tick()
  assert.match(app.text, /扫码恢复账号/)
  assert.equal([...app.timers.values()].filter((timer) => timer.ms === 2000).length, 0)
})

function pausedAccountState() {
  return { ...workState(), accounts: [{ id: 'a', label: '待验证账号', health: { state: 'available', checkedAt: new Date().toISOString() } }], activeAccountId: 'a',
    accountRequests: { a: { state: 'paused', code: 'RISK_CHALLENGE', message: '安全校验尚未完成，请核对官方页面后重新验证。' } } }
}

test('account request pauses take precedence over stale healthy checks and open only the selected verification page', async () => {
  const state = pausedAccountState()
  state.accounts.push({ id: 'b', label: '冷却账号', health: { state: 'available', checkedAt: new Date().toISOString() } })
  state.accountRequests.b = { state: 'cooldown', code: 'REQUEST_COOLDOWN', message: '请求暂时冷却，请稍后手动重试。', retryAt: '2030-02-01T01:02:03.000Z' }
  const app = modelPageHarness(state, path => {
    assert.equal(path, '/accounts/verify')
    state.login = { state: 'waiting', startedAt: 'verification-one', verification: true, awaitingConfirmation: true }
    return { login: state.login }
  })
  onTestFinished(() => app.unmount()); await app.flush()
  assert.match(app.text, /请求已暂停/)
  assert.match(app.text, /请求冷却中/)
  assert.doesNotMatch(app.text, /登录有效/)
  assert.match(app.text, /安全校验尚未完成/)
  assert.match(app.text, /预计可重试时间.*到期后请手动重试/)
  assert.equal(app.find(node => node.props?.['aria-label'] === '打开官方验证页面 — 冷却账号'), undefined)
  const start = app.find(node => node.props?.['aria-label'] === '打开官方验证页面 — 待验证账号').props.onClick
  await start(); await app.flush(); await start(); await app.flush()
  const calls = app.requests.filter(call => call.path === '/accounts/verify')
  assert.equal(calls.length, 1)
  assert.equal(calls[0].options.method, 'POST')
  assert.deepEqual(JSON.parse(calls[0].options.body), { id: 'a' })
  assert.equal(app.requests.filter(call => call.path === '/state').length, 1, 'opening the verification page must not replace its confirmed login status with an older state read')
  assert.match(app.text, /打开或取消页面不会解除暂停/)
  assert.ok(app.button('已完成核对，重新验证'))
  assert.match(app.text, /请求已暂停/)
  assert.equal(app.requests.some(call => call.path === '/models/test'), false)
})

test('verification confirmation waits for the official page, guards repeated events and refreshes only after a verified success', async () => {
  const state = pausedAccountState()
  state.login = { state: 'starting', startedAt: 'verification-one', verification: true, awaitingConfirmation: false }
  let confirmed = false
  const app = modelPageHarness(state, path => {
    if (path === '/login/status') {
      if (confirmed) {
        state.login = { state: 'success', verification: true }
        state.accountRequests = {}
      } else state.login = { ...state.login, state: 'waiting', awaitingConfirmation: true }
      return { login: state.login }
    }
    assert.equal(path, '/login/confirm')
    confirmed = true
    state.login = { ...state.login, awaitingConfirmation: false }
    return { login: state.login }
  })
  onTestFinished(() => app.unmount()); await app.flush()
  assert.equal(app.button('已完成核对，重新验证').props.disabled, true)
  await app.button('已完成核对，重新验证').props.onClick(); await app.flush()
  assert.equal(app.requests.some(call => call.path === '/login/confirm'), false)
  await app.tick()
  const confirm = app.button('已完成核对，重新验证').props.onClick
  assert.equal(app.button('已完成核对，重新验证').props.disabled, false)
  await confirm(); await app.flush(); await confirm(); await app.flush()
  const calls = app.requests.filter(call => call.path === '/login/confirm')
  assert.equal(calls.length, 1)
  assert.equal(calls[0].options.method, 'POST')
  assert.deepEqual(JSON.parse(calls[0].options.body), {})
  assert.equal(app.button('已完成核对，重新验证').props.disabled, true)
  assert.match(app.text, /请求已暂停/)
  await app.tick()
  assert.doesNotMatch(app.text, /请求已暂停/)
  assert.match(app.text, /账号已重新验证，本地暂停已解除；如仍处于请求冷却，请稍后手动重试/)
  assert.equal(app.button('已完成核对，重新验证'), undefined)
  assert.equal(app.requests.some(call => call.path === '/models/test'), false)
})

test('cancelling official verification preserves the account pause and stops polling without a state refresh', async () => {
  const state = pausedAccountState()
  state.login = { state: 'waiting', startedAt: 'verification-one', verification: true, awaitingConfirmation: true }
  const app = modelPageHarness(state, path => {
    assert.equal(path, '/login/cancel')
    state.login = { state: 'cancelled', verification: true, message: '账号验证已取消。' }
    return { login: state.login }
  })
  onTestFinished(() => app.unmount()); await app.flush()
  await app.button('取消验证').props.onClick(); await app.flush()
  assert.match(app.text, /账号验证已取消，本地暂停保持不变/)
  assert.match(app.text, /请求已暂停/)
  assert.equal(app.button('已完成核对，重新验证'), undefined)
  assert.equal(app.requests.some(call => call.path === '/login/confirm'), false)
  assert.equal(app.requests.filter(call => call.path === '/state').length, 1)
  assert.equal([...app.timers.values()].filter(timer => timer.ms === 2000).length, 0)
  assert.equal(app.find(node => node.props?.['aria-label'] === '打开官方验证页面 — 待验证账号').props.disabled, false)
})

test('a status response started before verification confirmation cannot re-enable the consumed confirmation', async () => {
  const state = pausedAccountState()
  state.login = { state: 'waiting', startedAt: 'verification-one', verification: true, awaitingConfirmation: true }
  let releaseStatus
  const app = modelPageHarness(state, path => {
    if (path === '/login/status') {
      const previous = structuredClone(state.login)
      return new Promise(resolve => { releaseStatus = () => resolve({ login: previous }) })
    }
    assert.equal(path, '/login/confirm')
    state.login = { ...state.login, awaitingConfirmation: false }
    return { login: state.login }
  })
  onTestFinished(() => { releaseStatus?.(); app.unmount() }); await app.flush()
  const polling = app.tick(); await app.flush()
  assert.equal(typeof releaseStatus, 'function')
  await app.button('已完成核对，重新验证').props.onClick(); await app.flush()
  releaseStatus(); await polling; await app.flush()
  assert.equal(app.button('已完成核对，重新验证').props.disabled, true)
  assert.match(app.text, /请求已暂停/)
})

test('confirmed cancellation stops polling without an extra state read', async () => {
  let state = { ...workState(), login: { state: 'waiting', startedAt: 'attempt-one' } }
  const app = pageHarness(async (path) => {
    if (path === '/state') return structuredClone(state)
    if (path === '/login/cancel') { state.login = { state: 'cancelled', message: '已取消登录' }; return { login: state.login } }
    throw new Error(path)
  })
  onTestFinished(() => app.unmount()); await app.flush()
  await app.button('取消登录').props.onClick(); await app.flush()
  assert.equal(app.button('取消登录'), undefined)
  assert.ok(app.button('重新登录'))
  assert.match(app.text, /登录已取消。/)
  assert.equal(app.requests.filter((call) => call.path === '/state').length, 1)
  assert.equal([...app.timers.values()].filter((timer) => timer.ms === 2000).length, 0)
})

test('a confirmed login start can be cancelled immediately without waiting for a full state refresh', async () => {
  let state = workState(), releaseUnnecessaryRead
  const app = pageHarness(async (path) => {
    if (path === '/state') {
      const result = structuredClone(state)
      if (state.login.state === 'waiting') return new Promise((resolve) => { releaseUnnecessaryRead = () => resolve(result) })
      return result
    }
    if (path === '/login/start') { state.login = { state: 'waiting', startedAt: 'attempt-one' }; return { login: state.login } }
    if (path === '/login/cancel') { state.login = { state: 'cancelled', message: '已取消登录' }; return { login: state.login } }
    throw new Error(path)
  })
  onTestFinished(() => { releaseUnnecessaryRead?.(); app.unmount() }); await app.flush()
  const starting = app.button('添加账号').props.onClick(); await app.flush()
  assert.equal(app.button('取消登录').props.disabled, false)
  await app.button('取消登录').props.onClick(); await app.flush(); await starting
  assert.equal(app.requests.filter((call) => call.path === '/login/cancel').length, 1)
  assert.equal(app.requests.filter((call) => call.path === '/state').length, 1)
  assert.ok(app.button('重新登录'))
})

test('a slow state snapshot from starting login cannot overwrite the account loaded by successful polling', async () => {
  let state = workState(), releaseOldState
  const app = pageHarness(async (path) => {
    if (path === '/state') {
      const result = structuredClone(state)
      if (state.login.state === 'waiting') return new Promise((resolve) => { releaseOldState = () => resolve(result) })
      return result
    }
    if (path === '/login/start') { state.login = { state: 'waiting', startedAt: 'attempt-one' }; return { login: state.login } }
    if (path === '/login/status') { state = { ...state, accounts: [{ id: 'a', label: '扫码成功的新账号' }], activeAccountId: 'a', login: { state: 'success' } }; return { login: state.login } }
    if (path === '/quota') return { accountId: 'a', quota: { windows: [] } }
    throw new Error(path)
  })
  onTestFinished(() => { releaseOldState?.(); app.unmount() }); await app.flush()
  const starting = app.button('添加账号').props.onClick(); await app.flush()
  await app.tick()
  assert.match(app.text, /扫码成功的新账号/)
  releaseOldState?.(); await starting; await app.flush()
  assert.match(app.text, /扫码成功的新账号/)
  assert.equal(app.button('取消登录'), undefined)
  assert.equal([...app.timers.values()].filter((timer) => timer.ms === 2000).length, 0)
})

test('cancelling a login that already completed still refreshes its newly saved account', async () => {
  let state = { ...workState(), login: { state: 'waiting', startedAt: 'attempt-one' } }
  const app = pageHarness(async (path) => {
    if (path === '/state') return structuredClone(state)
    if (path === '/login/cancel') { state = { ...state, accounts: [{ id: 'a', label: '取消前已完成的账号' }], activeAccountId: 'a', login: { state: 'success' } }; return { login: state.login } }
    if (path === '/quota') return { accountId: 'a', quota: { windows: [] } }
    throw new Error(path)
  })
  onTestFinished(() => app.unmount()); await app.flush()
  await app.button('取消登录').props.onClick(); await app.flush()
  assert.match(app.text, /取消前已完成的账号/)
  assert.equal(app.requests.filter((call) => call.path === '/state').length, 2)
  assert.equal([...app.timers.values()].filter((timer) => timer.ms === 2000).length, 0)
})

test('a late successful refresh from a cancelled login cannot overwrite a restarted attempt', async () => {
  let state = { ...workState(), login: { state: 'waiting', startedAt: 'attempt-one' } }, finishOldRefresh, holdRefresh = false
  const app = pageHarness(async (path) => {
    if (path === '/state') {
      const result = structuredClone(state)
      if (holdRefresh) { holdRefresh = false; return new Promise((resolve) => { finishOldRefresh = () => resolve(result) }) }
      return result
    }
    if (path === '/login/status') { state.login = { state: 'success' }; holdRefresh = true; return { login: state.login } }
    if (path === '/login/cancel') { state.login = { state: 'cancelled', message: '已取消登录' }; return { login: state.login } }
    if (path === '/login/start') { state.login = { state: 'waiting', startedAt: 'attempt-two', message: '第二次扫码登录' }; return { login: state.login } }
    throw new Error(path)
  })
  onTestFinished(() => app.unmount()); await app.flush()
  const polling = app.tick(); await app.flush()
  assert.equal(typeof finishOldRefresh, 'function')
  await app.button('取消登录').props.onClick(); await app.flush()
  await app.button('重新登录').props.onClick(); await app.flush()
  finishOldRefresh(); await polling
  assert.match(app.text, /第二次扫码登录/)
  assert.doesNotMatch(app.text, /豆包账号已连接/)
  assert.equal([...app.timers.values()].filter((timer) => timer.ms === 2000).length, 1)
})

test('a status response arriving during cancellation cannot restore a confirmed cancelled login', async () => {
  let state = { ...workState(), login: { state: 'waiting', startedAt: 'attempt-one' } }, finishStatus, finishCancel, finishRefresh, holdRefresh = false
  const app = pageHarness(async (path) => {
    if (path === '/state') {
      const result = structuredClone(state)
      if (holdRefresh) { holdRefresh = false; return new Promise((resolve) => { finishRefresh = () => resolve(result) }) }
      return result
    }
    if (path === '/login/status') return new Promise((resolve) => { finishStatus = () => { state.login = { state: 'success' }; holdRefresh = true; resolve({ login: state.login }) } })
    if (path === '/login/cancel') return new Promise((resolve) => { finishCancel = () => { state.login = { state: 'cancelled', message: '已取消登录' }; resolve({ login: state.login }) } })
    throw new Error(path)
  })
  onTestFinished(() => app.unmount()); await app.flush()
  const polling = app.tick(); await app.flush()
  const cancelling = app.button('取消登录').props.onClick(); await app.flush()
  finishStatus(); await app.flush()
  assert.equal(typeof finishRefresh, 'function')
  finishCancel(); await cancelling; await app.flush()
  finishRefresh(); await polling
  assert.ok(app.button('重新登录'))
  assert.doesNotMatch(app.text, /豆包账号已连接/)
})

test('login polling recovers from a temporary status request failure', async () => {
  let calls = 0
  const state = { ...workState(), login: { state: 'waiting', startedAt: 'attempt-one' } }
  const app = pageHarness(async (path) => {
    if (path === '/state') return structuredClone(state)
    if (path === '/login/status') { if (++calls === 1) throw new Error('temporary status failure'); state.login = { state: 'success' }; return { login: state.login } }
    throw new Error(path)
  })
  onTestFinished(() => app.unmount()); await app.flush()
  await app.tick()
  assert.ok(app.button('取消登录'))
  assert.equal([...app.timers.values()].filter((timer) => timer.ms === 2000).length, 1)
  await app.tick()
  assert.equal(calls, 2)
  assert.match(app.text, /豆包账号已连接/)
  assert.equal([...app.timers.values()].filter((timer) => timer.ms === 2000).length, 0)
})

test('login refresh switches to the newly selected account profile without leaking the prior account draft', async () => {
  let state = { ...loggedInModels([{ ...model }]), modelProfilesSupported: true }, releaseRefresh
  const app = pageHarness(async (path) => {
    if (path === '/state') {
      const result = structuredClone(state)
      if (state.login.state === 'success') return new Promise((resolve) => { releaseRefresh = () => resolve(result) })
      return result
    }
    if (path === '/login/start') { state = { ...state, login: { state: 'waiting', startedAt: 'example' } }; return { ok: true, login: state.login } }
    if (path === '/login/status') {
      state = { ...state, accounts: [...state.accounts, { id: 'b', label: '新账号' }], activeAccountId: 'b', models: [{ ...model, maxTokens: 4096 }, { ...model, id: 'new', name: 'New model' }], login: { state: 'success' } }
      return { ok: true, login: state.login }
    }
    if (path === '/quota') return { ok: true, accountId: state.activeAccountId, quota: { windows: [] } }
    throw new Error(path)
  })
  onTestFinished(() => app.unmount())
  await app.flush()
  await app.button('添加账号').props.onClick(); await app.flush()
  await app.clickTab('模型')
  const polling = app.tick()
  await app.flush()
  assert.equal(typeof releaseRefresh, 'function', 'the login state refresh must be in flight before editing')
  app.find((node) => node.props?.['aria-label'] === `上下文长度 — ${model.name}`).props.onChange({ target: { value: '81920' } })
  app.find((node) => node.props?.['aria-label'] === `启用 ${model.name}`).props.onChange({ target: { checked: false } })
  await app.flush()
  releaseRefresh(); await polling
  assert.equal(app.find((node) => node.props?.['aria-label'] === `上下文长度 — ${model.name}`).props.value, model.contextWindow)
  assert.equal(app.find((node) => node.props?.['aria-label'] === `启用 ${model.name}`).props.checked, true)
  assert.equal(app.button('保存模型配置').props.disabled, true)
  assert.ok(app.find((node) => node.props?.['aria-label'] === '启用 New model'), 'the newly selected account loads its own catalog')
  assert.match(app.text, /切回原账号可继续编辑/)
  await app.clickTab('账号')
  assert.match(app.text, /新账号/)
  await app.clickTab('模型')
  app.button('放弃修改').props.onClick(); await app.flush()
  assert.equal(app.find((node) => node.props?.['aria-label'] === `上下文长度 — ${model.name}`).props.value, model.contextWindow)
  assert.equal(app.find((node) => node.props?.['aria-label'] === `启用 ${model.name}`).props.checked, true)
  assert.ok(app.find((node) => node.props?.['aria-label'] === '启用 New model'))
  assert.equal(app.button('保存模型配置').props.disabled, true)
})

test('account changes discard slow quota results from the prior account', async () => {
  let state = { ...workState(), accounts: [{ id: 'a', label: '账号A', source: 'browser' }, { id: 'b', label: '账号B', source: 'manual' }], activeAccountId: 'a' }
  let resolveOld, oldSignal
  const app = pageHarness(async (path, options) => {
    if (path === '/state') return structuredClone(state)
    if (path === '/accounts/activate') { state.activeAccountId = JSON.parse(options.body).id; return { ok: true } }
    if (path === '/quota' && state.activeAccountId === 'a') { oldSignal = options.signal; return new Promise((resolve) => { resolveOld = resolve }) }
    if (path === '/quota') return { ok: true, accountId: 'b', quota: { available: 22, windows: [], updatedAt: new Date().toISOString() } }
    throw new Error(path)
  })
  await app.flush()
  assert.ok(resolveOld)
  await accountSwitchButton(app, '账号B').props.onClick()
  await app.flush()
  assert.equal(oldSignal.aborted, true)
  resolveOld({ ok: true, accountId: 'a', quota: { available: 999999, windows: [], updatedAt: new Date().toISOString() } })
  await app.flush()
  assert.match(quotaText(app), /22/)
  assert.doesNotMatch(app.text, /999,999/)
  app.unmount()
})

test.each([
  { name: 'missing projection hook', props: {}, visible: false },
  { name: 'undefined projection', projection: undefined, visible: false },
  { name: 'null projection', projection: null, visible: false },
  { name: 'no selected model', projection: {}, visible: false },
  { name: 'selection without a provider', projection: { next: {}, lastUsed: { provider: 'doubao' } }, visible: false },
  { name: 'null provider', projection: { next: { provider: null } }, visible: false },
  { name: 'empty provider', projection: { next: { provider: '' } }, visible: false },
  { name: 'another provider despite a previous Doubao selection', projection: { next: { provider: 'deepseek', model: 'GLM-5.3' }, lastUsed: { provider: 'doubao' } }, visible: false },
  { name: 'Doubao selection despite a previous other provider', projection: { next: { provider: 'doubao', model: 'GLM-5.3' }, lastUsed: { provider: 'deepseek' } }, visible: true },
  { name: 'previous Doubao selection with no next model', projection: { lastUsed: { provider: 'doubao' } }, visible: true },
  { name: 'previous Doubao selection with a null next model', projection: { next: null, lastUsed: { provider: 'doubao' } }, visible: true },
  { name: 'previous selection without a provider', projection: { lastUsed: {} }, visible: false },
])('composer credits follow the model provider for $name', async ({ props, projection, visible }) => {
  const app = pageHarness(async (path) => {
    assert.equal(path, '/state')
    return workState()
  }, null, (ui) => ui.ComposerAccountChip(props || { useProjection: (key) => { assert.equal(key, 'modelSelection'); return projection } }))
  onTestFinished(() => app.unmount())
  await app.flush()
  assert.equal(Boolean(app.find((node) => node.props?.className === 'dbd-chip-trigger')), visible)
  assert.equal(app.requests.length, visible ? 1 : 0)
  assert.equal(app.timers.size, visible ? 1 : 0)
})

test('composer selection changes close the popover, stop polling and ignore stale quota responses after returning', async () => {
  const state = manualCheckinState()
  let provider = 'deepseek', deferQuota = false, finishOldQuota, oldSignal
  const app = pageHarness(async (path, options) => {
    if (path === '/state') return structuredClone(state)
    assert.equal(path, '/quota')
    if (deferQuota) {
      oldSignal = options.signal
      return new Promise((resolve) => { finishOldQuota = resolve })
    }
    return { accountId: 'a', quota: structuredClone(state.accounts[0].quota) }
  }, null, (ui) => ui.ComposerAccountChip({ useProjection: () => ({ next: { provider } }) }))
  onTestFinished(() => app.unmount())
  const trigger = () => app.find((node) => node.props?.className === 'dbd-chip-trigger')
  const popover = () => app.find((node) => node.props?.className === 'dbd-credit-pop')
  await app.flush()
  assert.equal(trigger(), undefined)
  assert.equal(app.requests.length, 0)
  assert.equal(app.timers.size, 0)

  provider = 'doubao'; app.rerender(); await app.flush()
  assert.match(app.textOf(trigger()), /积分 20/)
  trigger().props.onClick(); await app.flush()
  assert.ok(popover())
  deferQuota = true
  const poll = [...app.timers.values()].find((timer) => timer.ms === 60_000)
  poll.fn(); await app.flush()
  assert.equal(typeof finishOldQuota, 'function')
  provider = 'deepseek'; app.rerender(); await app.flush()
  assert.equal(trigger(), undefined)
  assert.equal(popover(), undefined)
  assert.equal(app.timers.size, 0)
  assert.equal(oldSignal.aborted, true)
  const readsBeforeReturn = app.requests.length
  await app.flush()
  assert.equal(app.requests.length, readsBeforeReturn)

  state.accounts[0].quota.available = 55; deferQuota = false
  provider = 'doubao'; app.rerender(); await app.flush()
  assert.match(app.textOf(trigger()), /积分 55/)
  assert.equal(trigger().props['aria-expanded'], false)
  assert.equal(popover(), undefined)
  assert.equal(app.timers.size, 1)
  assert.equal(app.requests.length, readsBeforeReturn + 2)
  finishOldQuota({ accountId: 'a', quota: { available: 999999 } }); await app.flush()
  assert.match(app.textOf(trigger()), /积分 55/)
  assert.doesNotMatch(app.text, /999,999/)
})

test('composer credit popover shows account balances, expiring points, refresh and account switching', async () => {
  let state = { ...workState(), accounts: [
    { id: 'a', label: '主账号', quota: { available: 13810.93, expiringSoon: 30.22, updatedAt: '2026-11-28T10:00:00.000Z' } },
    { id: 'b', label: '备用账号', quota: { available: 420, windows: [] } },
  ], activeAccountId: 'a' }
  let refreshCount = 0, openedSettings = 0
  const app = pageHarness(async (path, options) => {
    if (path === '/state') return structuredClone(state)
    if (path === '/quota') return { ok: true, accountId: state.activeAccountId, quota: structuredClone(state.accounts.find((account) => account.id === state.activeAccountId).quota) }
    if (path === '/quotas/refresh') { refreshCount++; return { ...structuredClone(state), errors: {} } }
    if (path === '/accounts/activate') { state.activeAccountId = JSON.parse(options.body).id; return { ok: true } }
    throw new Error(path)
  }, null, (ui) => ui.ComposerAccountChip({ useProjection: () => ({ next: { provider: 'doubao' } }), openSettings: () => { openedSettings++ } }))
  await app.flush()
  assert.match(app.text, /积分 13,810\.93/)
  app.find((node) => node.props?.['aria-haspopup'] === 'dialog').props.onClick()
  await app.flush()
  assert.match(app.text, /豆包账号与积分/)
  assert.match(app.text, /主账号/)
  assert.match(app.text, /备用账号/)
  assert.match(app.text, /30\.22 积分即将到期/)
  assert.match(app.text, /更新于/)
  assert.match(app.text, /尚无余额更新时间/)
  assert.equal(app.find((node) => node.props?.className === 'dbd-credit-account')?.props.onClick, undefined, 'account names are informational and do not trigger a desktop-account change')
  app.find((node) => node.props?.['aria-label'] === '刷新所有账号积分').props.onClick()
  await app.flush()
  assert.equal(refreshCount, 1)
  const alternate = app.find((node) => node.props?.['aria-label'] === '切换账号 — 备用账号')
  await alternate.props.onClick()
  await app.flush()
  assert.equal(state.activeAccountId, 'b')
  assert.match(app.text, /插件当前账号/)
  app.find((node) => node.props?.className === 'dbd-credit-manage').props.onClick()
  assert.equal(openedSettings, 1)
  app.unmount()
})

test('composer credit panel separates account status from explicit actions and links paused requests to recovery', async () => {
  const retryAt = '2026-12-14T13:30:00.000Z'
  const state = { ...workState(), accounts: [
    { id: 'a', label: '主账号', quota: { available: 20, updatedAt: '2026-12-14T12:00:00.000Z' } },
    { id: 'b', label: '备用账号', quota: { available: 40 }, health: { state: 'available' } },
  ], activeAccountId: 'a', accountRequests: {
    a: { state: 'paused', code: 'RISK_CHALLENGE', message: '需要完成官方安全验证。' },
    b: { state: 'cooldown', code: 'REQUEST_COOLDOWN', message: '账号请求正在本地冷却。', retryAt },
  } }
  let openedSettings = 0
  const app = pageHarness(async path => {
    if (path === '/state') return structuredClone(state)
    if (path === '/quota') return { accountId: 'a', quota: structuredClone(state.accounts[0].quota) }
    throw new Error(path)
  }, null, ui => ui.ComposerAccountChip({ useProjection: () => ({ next: { provider: 'doubao' } }), openSettings: () => { openedSettings++ } }))
  onTestFinished(() => app.unmount()); await app.flush()
  assert.match(app.textOf(app.find(node => node.props?.className === 'dbd-chip-trigger')), /主账号 · 积分 20 · 已暂停/)
  app.find(node => node.props?.['aria-haspopup'] === 'dialog').props.onClick(); await app.flush()
  assert.match(app.text, /模型请求已暂停.*需要完成官方安全验证/)
  assert.match(app.text, /模型请求冷却中/)
  const localRetryAt = new Date(retryAt).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })
  assert.ok(app.text.includes(`预计 ${localRetryAt} 后可手动重试`))
  const recovery = app.find(node => node.props?.className === 'dbd-credit-recovery')
  assert.ok(recovery)
  recovery.props.onClick()
  await app.flush()
  assert.equal(openedSettings, 1)
  assert.equal(app.find(node => node.props?.className === 'dbd-credit-pop'), undefined, 'opening recovery settings closes the compact panel')
})

test('compact model cards preserve hidden work metadata and drafts across tab changes and saves', async () => {
  const state = loggedInModels([
    { ...model, source: 'remote', badge: '新上线 0.80x · 小额免费', tools: false, reasoning: true, reasoningLevels: [{ id: '3', name: '低', level: 3 }, { id: '8', name: '中', level: 8 }, { id: '5', name: '高', level: 5 }] },
    { ...model, id: 'plain', modelItemKey: 'plain', name: '普通模型', source: 'fallback' },
  ])
  const original = structuredClone(state.models)
  let saved
  const app = pageHarness(async (path, options) => {
    if (path === '/state') return structuredClone(state)
    if (path === '/models/save') { saved = JSON.parse(options.body); state.models = saved.models; return { ok: true } }
    throw new Error(path)
  })
  await app.flush(); await app.clickTab('模型')
  const card = () => app.find((node) => node.type === 'article' && node.props?.className === 'dbd-model' && node.props.key === model.id)
  const row = (className) => card().props.children.find((node) => node?.props?.className === className)
  const heading = row('dbd-model-heading')
  const controls = heading.props.children.find((node) => node?.props?.className === 'dbd-model-controls')
  assert.equal(app.textOf(controls), '图片开启思考')
  assert.match(app.textOf(heading), /Example新上线 0\.80x小额免费/)
  assert.match(app.textOf(row('dbd-model-meta')), /上下文预算 128K默认输出 8\.2K默认推理强度/)
  assert.match(app.textOf(row('dbd-model-tools')), /上下文长度.*测试模型/)
  assert.deepEqual(Array.from(card().props.children.filter(Boolean), node => node.props.className), ['dbd-model-heading', 'dbd-model-meta', 'dbd-model-tools'])
  const extras = () => app.find((node) => node.props?.role === 'switch' && node.props['aria-label'] === '预设与专项测试')
  assert.equal(extras().props['aria-checked'], false)
  extras().props.onClick(); await app.flush()
  assert.equal(extras().props['aria-checked'], true)
  assert.match(app.textOf(row('dbd-model-extras')), /推理预设.*测试思考/)
  assert.equal(app.button('保存模型配置').props.disabled, true, 'showing extras does not change the model settings')
  assert.equal(app.find((node) => node.type === 'input' && node.props?.type === 'number'), undefined)
  assert.equal(app.find((node) => node.props?.className === 'dbd-model-source'), undefined)
  assert.doesNotMatch(app.textOf(card()), /更多参数|最大输出 Tokens|思考模式|Harness 工具桥接|推理能力|移除模型|在线目录|兜底目录|手动添加|Key:/)
  assert.equal(app.textOf(modelSaveStatus(app)), '', 'an unchanged model configuration needs no synchronization message')
  const effort = () => app.find((node) => node.type === 'select' && node.props?.['aria-label'] === '默认推理强度 — Example')
  const context = () => app.find((node) => node.type === 'select' && node.props?.['aria-label'] === '上下文长度 — Example')
  const thinking = () => app.find((node) => node.props?.['aria-label'] === '开启思考 — Example')
  const images = app.find((node) => node.props?.['aria-label'] === '图片输入 — Example')
  const plainThinking = app.find((node) => node.props?.['aria-label'] === '开启思考 — 普通模型')
  assert.equal(images.props.checked, false); assert.equal(images.props.disabled, false)
  for (const [label, value] of [['低消耗', '3'], ['深度推理', '5'], ['日常', '8']]) {
    app.button(label).props.onClick(); await app.flush()
    assert.equal(effort().props.value, value, 'use catalog order even when numeric levels are not monotonic')
  }
  extras().props.onClick(); await app.flush()
  assert.equal(row('dbd-model-extras'), undefined)
  assert.equal(effort().props.value, '8', 'hiding extras preserves the preset selection')
  images.props.onChange({ target: { checked: true } }); await app.flush()
  assert.equal(app.find((node) => node.props?.['aria-label'] === '图片输入 — Example').props.checked, true)
  assert.equal(plainThinking.props.checked, false); assert.equal(plainThinking.props.disabled, true)
  assert.equal(thinking().props.checked, true, 'legacy auto thinking remains selected for a reasoning model')
  effort().props.onChange({ target: { value: '8' } })
  context().props.onChange({ target: { value: '512000' } })
  await app.flush()
  thinking().props.onChange({ target: { checked: false } }); await app.flush()
  assert.equal(thinking().props.checked, false)
  assert.equal(effort().props.disabled, true)
  assert.equal(effort().props.value, '8', 'turning thinking off preserves the selected effort')
  thinking().props.onChange({ target: { checked: true } }); await app.flush()
  assert.equal(thinking().props.checked, true)
  assert.equal(effort().props.disabled, false)
  const checkbox = () => app.find((node) => node.type === 'input' && node.props?.type === 'checkbox' && node.props['aria-label'] === '启用 Example')
  assert.equal(checkbox().props.checked, true)
  checkbox().props.onChange({ target: { checked: false } })
  await app.flush(); await app.clickTab('账号'); await app.clickTab('模型')
  assert.equal(checkbox().props.checked, false)
  assert.equal(effort().props.value, '8')
  assert.equal(context().props.value, 512000)
  await app.button('保存模型配置').props.onClick(); await app.flush()
  assert.equal(saved.models[0].modelItemKey, 'example')
  assert.equal(saved.models[0].mode, 'work')
  assert.equal(saved.models[0].enabled, false)
  assert.equal(saved.models[0].images, true)
  assert.equal(saved.models[0].defaultReasoningEffort, '8')
  assert.equal(saved.models[0].contextWindow, 512000)
  assert.equal(saved.models[0].thinking, 'enabled')
  for (const key of ['id', 'name', 'modelItemKey', 'mode', 'source', 'badge', 'maxTokens', 'reasoning', 'tools', 'reasoningLevels']) assert.deepEqual(saved.models[0][key], original[0][key], `hidden ${key} must survive a card edit`)
  assert.deepEqual(saved.models[1], original[1], 'a nonreasoning model retains its original capability and thinking metadata')
  app.unmount()
})

test('image input controls reflect each model configuration and Seedream exposes only image output', async () => {
  const state = { ...workState(), models: [
    { ...model, images: true },
    { ...model, id: 'text-only', name: '文字模型', images: false, enabled: false },
    { ...model, id: 'image-gen', name: 'Seedream', images: false },
  ] }
  const app = pageHarness(async (path) => {
    if (path === '/state') return structuredClone(state)
    throw new Error(path)
  })
  await app.flush(); await app.clickTab('模型')
  const images = app.find((node) => node.props?.['aria-label'] === '图片输入 — Example')
  assert.equal(images.props.checked, true); assert.equal(images.props.disabled, false)
  const textOnly = app.find((node) => node.props?.['aria-label'] === '图片输入 — 文字模型')
  assert.equal(textOnly.props.checked, false); assert.equal(textOnly.props.disabled, true)
  assert.ok(app.find((node) => node.props?.['aria-label'] === '生图输出 — Seedream'))
  assert.equal(app.find((node) => node.props?.['aria-label'] === '图片输入 — Seedream'), undefined)
  app.unmount()
})

test('model cards explain subscription requirements for both legacy Pro settings and restricted image carriers', async () => {
  const state = { ...workState(), models: [
    { ...model, name: '豆包 2.1 Pro', badge: '0.65x' },
    { ...model, id: 'image-gen', name: '豆包 生图（Seedream）', subscriptionRequired: true },
    { ...model, id: 'lite', name: '豆包 2.1 Lite' },
  ] }
  const app = pageHarness(async (path) => {
    if (path === '/state') return structuredClone(state)
    throw new Error(path)
  })
  await app.flush(); await app.clickTab('模型')
  const requirement = app.find((node) => node.props?.id === 'dbd-model-subscription')
  assert.match(app.textOf(requirement), /豆包 2.1 Pro、豆包 生图（Seedream） 为订阅专享模型/)
  assert.match(app.textOf(requirement), /积分余额不代表已取得订阅资格/)
  const enable = (name) => app.find((node) => node.props?.['aria-label'] === `启用 ${name}`)
  assert.equal(enable('豆包 2.1 Pro').props['aria-describedby'], requirement.props.id)
  assert.equal(enable('豆包 生图（Seedream）').props['aria-describedby'], requirement.props.id)
  assert.equal(enable('豆包 2.1 Lite').props['aria-describedby'], undefined)
  assert.equal(enable('豆包 2.1 Pro').props.disabled, false, 'unknown account eligibility must not block explicit subscriber selection')
  app.unmount()
})

test('model save feedback remains beside the button, survives tab changes and locks duplicate submissions', async () => {
  const state = { ...workState(), models: [{ ...model }] }
  let finishSave, finishRefresh, submitted
  const app = pageHarness(async (path, options) => {
    if (path === '/state') {
      if (submitted) return new Promise((resolve) => { finishRefresh = resolve })
      return structuredClone(state)
    }
    assert.equal(path, '/models/save')
    submitted = JSON.parse(options.body).models
    await new Promise((resolve) => { finishSave = resolve })
    state.models = submitted
    return { ok: true }
  })
  onTestFinished(() => app.unmount())
  await app.flush(); await app.clickTab('模型')
  assert.equal(modelSaveStatus(app).props['data-state'], 'idle')
  assert.equal(app.textOf(modelSaveStatus(app)), '')
  assert.equal(app.button('保存模型配置').props.disabled, true)
  app.find((node) => node.props?.['aria-label'] === '启用 Example').props.onChange({ target: { checked: false } })
  await app.flush()
  const save = app.button('保存模型配置').props.onClick
  const pending = save()
  await save(); await app.flush()
  assert.equal(app.requests.filter((call) => call.path === '/models/save').length, 1)
  assert.equal(modelSaveStatus(app).props['data-state'], 'saving')
  assert.equal(app.button('保存中…').props.disabled, true)
  assert.equal(app.button('放弃修改').props.disabled, true)
  finishSave(); await app.flush()
  assert.equal(typeof finishRefresh, 'function')
  assert.equal(modelSaveStatus(app).props['data-state'], 'saving', 'saving feedback must remain while the canonical state is loading')
  finishRefresh(structuredClone(state)); await pending; await app.flush()
  assert.equal(modelSaveStatus(app).props['data-state'], 'success')
  assert.match(app.textOf(modelSaveStatus(app)), /工作模型配置已保存，已通知 Harness 更新列表。/)
  assert.equal(modelSaveStatus(app).props['data-dirty'], false)
  assert.equal(app.button('已保存').props.disabled, true)
  assert.equal(app.button('放弃修改').props.disabled, true)
  const dismiss = app.find((node) => node.props?.['aria-label'] === '关闭提示')
  if (dismiss) { dismiss.props.onClick(); await app.flush() }
  assert.equal(modelSaveStatus(app).props['data-state'], 'success', 'closing the top flash must not clear the save bar confirmation')
  await app.clickTab('账号'); await app.clickTab('模型')
  assert.equal(modelSaveStatus(app).props['data-state'], 'success')
  assert.equal(app.button('已保存').props.disabled, true)
  app.find((node) => node.props?.['aria-label'] === '启用 Example').props.onChange({ target: { checked: true } })
  await app.flush()
  assert.equal(modelSaveStatus(app).props['data-state'], 'idle')
  assert.equal(modelSaveStatus(app).props['data-dirty'], true)
  assert.doesNotMatch(app.textOf(modelSaveStatus(app)), /已保存/)
  assert.equal(app.button('保存模型配置').props.disabled, false)
})

test('failed model saves keep the draft and show a local error until a successful retry', async () => {
  const state = { ...workState(), models: [{ ...model }] }
  let saveCount = 0
  const app = pageHarness(async (path, options) => {
    if (path === '/state') return structuredClone(state)
    assert.equal(path, '/models/save')
    if (++saveCount === 1) return Response.json({ ok: false, error: '配置文件暂时不可写' }, { status: 500 })
    state.models = JSON.parse(options.body).models
    return { ok: true }
  })
  onTestFinished(() => app.unmount())
  await app.flush(); await app.clickTab('模型')
  app.find((node) => node.props?.['aria-label'] === '启用 Example').props.onChange({ target: { checked: false } })
  await app.flush()
  await app.button('保存模型配置').props.onClick(); await app.flush()
  assert.equal(modelSaveStatus(app).props['data-state'], 'error')
  assert.match(app.textOf(modelSaveStatus(app)), /配置文件暂时不可写/)
  assert.equal(modelSaveStatus(app).props['data-dirty'], true)
  assert.equal(app.find((node) => node.props?.['aria-label'] === '启用 Example').props.checked, false)
  assert.equal(state.models[0].enabled, true, 'a failed POST must not change the saved baseline')
  assert.equal(app.button('保存模型配置').props.disabled, false)
  assert.equal(app.button('放弃修改').props.disabled, false)
  await app.button('保存模型配置').props.onClick(); await app.flush()
  assert.equal(saveCount, 2)
  assert.equal(modelSaveStatus(app).props['data-state'], 'success')
  assert.doesNotMatch(app.textOf(modelSaveStatus(app)), /配置文件暂时不可写/)
  assert.equal(state.models[0].enabled, false)
  assert.equal(app.button('已保存').props.disabled, true)
})

test('a confirmed model save remains saved when the following state refresh fails and does not post twice', async () => {
  const state = { ...workState(), models: [{ ...model }] }
  let committed = false
  const app = pageHarness(async (path, options) => {
    if (path === '/state') {
      if (committed) return Response.json({ ok: false, error: '刷新接口暂时不可用' }, { status: 503 })
      return structuredClone(state)
    }
    assert.equal(path, '/models/save')
    state.models = JSON.parse(options.body).models
    committed = true
    return { ok: true }
  })
  onTestFinished(() => app.unmount())
  await app.flush(); await app.clickTab('模型')
  app.find((node) => node.props?.['aria-label'] === '启用 Example').props.onChange({ target: { checked: false } })
  await app.flush()
  await app.button('保存模型配置').props.onClick(); await app.flush()
  assert.equal(modelSaveStatus(app).props['data-state'], 'warning')
  assert.match(app.textOf(modelSaveStatus(app)), /配置已保存，但页面状态刷新失败。请重新加载页面确认。/)
  assert.match(app.textOf(modelSaveStatus(app)), /刷新接口暂时不可用/)
  assert.equal(modelSaveStatus(app).props['data-dirty'], false)
  assert.equal(app.button('已保存').props.disabled, true)
  assert.equal(app.button('放弃修改').props.disabled, true)
  assert.equal(app.requests.filter((call) => call.path === '/models/save').length, 1)
  await app.clickTab('账号'); await app.clickTab('模型')
  assert.equal(modelSaveStatus(app).props['data-state'], 'warning')
  assert.equal(app.button('已保存').props.disabled, true)
  assert.equal(app.requests.filter((call) => call.path === '/models/save').length, 1, 'a refresh failure or tab change must not automatically repeat the confirmed save')
  app.find((node) => node.props?.['aria-label'] === '启用 Example').props.onChange({ target: { checked: true } })
  await app.flush()
  assert.equal(modelSaveStatus(app).props['data-state'], 'idle')
  assert.equal(modelSaveStatus(app).props['data-dirty'], true)
  assert.equal(app.button('保存模型配置').props.disabled, false)
})

test('invalid hidden output metadata is rejected in the save bar without sending a save request', async () => {
  const state = { ...workState(), models: [{ ...model, maxTokens: 0 }] }
  const app = modelPageHarness(state)
  onTestFinished(() => app.unmount())
  await app.flush(); await app.clickTab('模型')
  assert.equal(app.find((node) => node.type === 'input' && node.props?.type === 'number'), undefined)
  app.find((node) => node.props?.['aria-label'] === '启用 Example').props.onChange({ target: { checked: false } }); await app.flush()
  await app.button('保存模型配置').props.onClick(); await app.flush()
  assert.equal(modelSaveStatus(app).props['data-state'], 'error')
  assert.match(app.textOf(modelSaveStatus(app)), /最大输出/)
  assert.equal(modelSaveStatus(app).props['data-dirty'], true)
  assert.equal(app.requests.filter((call) => call.path === '/models/save').length, 0)
  assert.equal(app.button('保存模型配置').props.disabled, false)
})

test.each(['discard', 'discover'])('%s clears an earlier model save confirmation', async (action) => {
  const state = { ...workState(), accounts: [{ id: 'a', label: '主账号' }], models: [{ ...model }] }
  const app = modelPageHarness(state, (path, options) => {
    if (path === '/models/save') { state.models = JSON.parse(options.body).models; return { ok: true } }
    assert.equal(path, '/models/discover')
    return { ok: true, count: state.models.length }
  })
  onTestFinished(() => app.unmount())
  await app.flush(); await app.clickTab('模型')
  const checkbox = () => app.find((node) => node.props?.['aria-label'] === '启用 Example')
  checkbox().props.onChange({ target: { checked: false } }); await app.flush()
  await app.button('保存模型配置').props.onClick(); await app.flush()
  assert.equal(modelSaveStatus(app).props['data-state'], 'success')
  if (action === 'discard') {
    checkbox().props.onChange({ target: { checked: true } }); await app.flush()
    app.button('放弃修改').props.onClick()
  } else {
    await app.button('同步在线目录').props.onClick()
  }
  await app.flush()
  assert.equal(modelSaveStatus(app).props['data-state'], 'idle')
  assert.doesNotMatch(app.textOf(modelSaveStatus(app)), /已保存/)
  assert.ok(app.button('保存模型配置'))
  assert.equal(modelSaveStatus(app).props['data-dirty'], false)
  assert.equal(app.requests.filter((call) => call.path === '/models/save').length, 1)
})

test.each([{ checkinEnabled: false, autoCheckin: false }, { checkinEnabled: true, autoCheckin: true }, { autoCheckin: true }])('settings gate check-in controls by capability without issuing claims on render with flags %j', async (flags) => {
  assert.match(source, /run\(['"]\/checkin\/settings/)
  assert.match(source, /plan\?\.state === 'retry' && claimError/)
  assert.match(source, /run\(['"]\/checkin\/status/)
  assert.match(source, /run\(['"]\/checkin['"], \{ id: account\.id \}/)
  assert.match(source, /run\(['"]\/checkin\/all/)
  const state = { ...manualCheckinState(), ...flags }
  if (!Object.hasOwn(flags, 'checkinEnabled')) delete state.checkinEnabled
  const app = pageHarness(async (path, options) => {
    if (path === '/state') return structuredClone(state)
    if (path === '/quota') return { accountId: state.activeAccountId, quota: state.accounts.find((account) => account.id === state.activeAccountId).quota }
    if (path === '/quotas/refresh') { state.accounts[0].quota.available = 77; return { ...structuredClone(state), errors: {} } }
    if (path === '/accounts/check') return { ok: true, checks: [] }
    if (path === '/accounts/activate') { state.activeAccountId = JSON.parse(options.body).id; return { ok: true } }
    throw new Error(path)
  })
  onTestFinished(() => app.unmount())
  await app.flush()
  assert.equal(Boolean(checkinButton(app)), flags.checkinEnabled === true)
  assert.equal(Boolean(autoCheckinSwitch(app)), flags.checkinEnabled === true)
  assert.equal(app.find((node) => node.type?.name === 'CheckinButton'), undefined)
  assert.equal(app.find((node) => node.type === 'input' && /签到/.test(node.props?.['aria-label'] || '')), undefined)
  assert.equal(app.find((node) => node.props?.className === 'dbd-quota'), undefined, 'account balances must not appear in a separate card')
  assert.match(quotaText(app, 'a'), /20/)
  assert.match(quotaText(app, 'b'), /40/)
  assert.ok(app.button('导入')); assert.ok(app.button('导出全部'))
  await app.clickTab('模型')
  app.find((node) => node.props?.['aria-label'] === '启用 Example').props.onChange({ target: { checked: false } })
  await app.flush(); await app.clickTab('账号')
  await app.button('刷新额度').props.onClick(); await app.flush()
  assert.match(quotaText(app), /77/)
  await app.button('检查全部账号').props.onClick(); await app.flush()
  await accountSwitchButton(app, '备用账号').props.onClick(); await app.flush()
  assert.equal(state.activeAccountId, 'b')
  assert.match(quotaText(app), /40/)
  await app.clickTab('模型')
  assert.equal(app.find((node) => node.props?.['aria-label'] === '启用 Example').props.checked, false)
  assert.equal(app.requests.filter((call) => call.path.startsWith('/checkin')).length, 0)
})

test('settings multi-account check-in starts immediately without a confirmation, sends one batch request and reports partial results', async () => {
  const state = manualCheckinState()
  let finishBatch
  const app = pageHarness(async (path, options) => {
    if (path === '/state') return structuredClone(state)
    if (path === '/quota') return { accountId: 'a', quota: structuredClone(state.accounts[0].quota) }
    if (path === '/checkin/all') {
      assert.deepEqual(JSON.parse(options.body), {})
      return new Promise((resolve) => { finishBatch = resolve })
    }
    throw new Error(`unexpected request ${path}`)
  })
  onTestFinished(() => app.unmount())
  await app.flush()
  const button = checkinButton(app)
  assert.ok(button)
  button.props.onClick(); await app.flush()
  assert.equal(app.confirmations.length, 0, 'check-in must execute without a confirmation dialog')
  assert.deepEqual(app.requests.filter((call) => call.path === '/checkin/all').map((call) => call.options.body), ['{}'])
  assert.equal(checkinButton(app).props.disabled, true)
  await button.props.onClick()
  assert.equal(app.requests.filter((call) => call.path === '/checkin/all').length, 1)
  const next = structuredClone(state)
  next.accounts[0].quota.available = 40
  next.accounts[0].checkin = { date: checkinDay(), status: 'success', reward: 20 }
  finishBatch({ ...next, results: [
    { accountId: 'a', ok: true, checkin: { status: 'success', reward: 20 } },
    { accountId: 'b', ok: false, error: '账号登录已失效，请重新登录。', code: 'SESSION_EXPIRED' },
  ] })
  await app.flush()
  assert.match(app.text, /新增领取 1 个/)
  assert.match(app.text, /失败 1 个/)
  assert.match(app.text, /备用账号/)
  assert.match(quotaText(app), /40/)
  assert.equal(Boolean(checkinButton(app).props.disabled), false)
  assert.equal(app.requests.filter((call) => call.path === '/checkin').length, 0)
  assert.equal(app.requests.filter((call) => call.path === '/checkin/settings').length, 0)
})

test('batch check-in shows a shared failure reason once and leaves each account reason visible after dismissing the summary', async () => {
  const state = manualCheckinState()
  const message = '无法读取独立登录浏览器的状态。'
  const app = pageHarness(async (path) => {
    if (path === '/state') return structuredClone(state)
    if (path === '/quota') return { accountId: 'a', quota: state.accounts[0].quota }
    if (path === '/checkin/all') {
      for (const account of state.accounts) account.checkin = { date: checkinDay(), status: 'error', message, code: 'BROWSER_PROTOCOL' }
      return { ...structuredClone(state), errors: { a: message, b: message }, results: state.accounts.map((account) => ({ accountId: account.id, ok: false, error: message, code: 'BROWSER_PROTOCOL' })) }
    }
    throw new Error(path)
  })
  onTestFinished(() => app.unmount())
  await app.flush(); checkinButton(app).props.onClick(); await app.flush()
  const summary = app.find((node) => node.props?.className === 'dbd-flash dbd-flash-error')
  assert.ok(summary)
  const summaryText = app.textOf(summary)
  assert.match(summaryText, /失败 2 个。未完成：主账号、备用账号。失败原因：无法读取独立登录浏览器的状态/)
  assert.equal(summaryText.split('无法读取独立登录浏览器的状态').length - 1, 1)
  app.find((node) => node.props?.['aria-label'] === '关闭提示').props.onClick(); await app.flush()
  assert.equal(app.find((node) => node.props?.className === 'dbd-flash dbd-flash-error'), undefined)
  for (const account of state.accounts) {
    assert.doesNotMatch(quotaText(app, account.id), /积分刷新失败|无法读取独立登录浏览器的状态/)
    const reason = app.find((node) => node.props?.['aria-label'] === account.label + '的签到失败原因')
    assert.equal(reason.type, 'p')
    assert.equal(reason.props.role, 'status')
    assert.equal(app.textOf(reason), message)
  }
})

test('batch check-in bounds distinct failure details, handles missing messages and hides stale account failures', async () => {
  const state = manualCheckinState()
  state.accounts = Array.from({ length: 5 }, (_, index) => ({ id: 'account-' + index, label: '账号' + index, quota: { available: 20, windows: [] } }))
  state.activeAccountId = state.accounts[0].id
  state.accounts[0].checkin = { date: '2000-01-01', status: 'error', message: '昨日旧错误' }
  const errors = ['长'.repeat(220), '  网络异常\n  请检查代理。  ', undefined, '不应展示的第四条原因', '不应展示的第五条原因']
  const app = pageHarness(async (path) => {
    if (path === '/state') return structuredClone(state)
    if (path === '/quota') return { accountId: state.activeAccountId, quota: state.accounts[0].quota }
    if (path === '/checkin/all') return { ...structuredClone(state), results: state.accounts.map((account, index) => ({ accountId: account.id, ok: false, error: errors[index] })) }
    throw new Error(path)
  })
  onTestFinished(() => app.unmount())
  await app.flush()
  assert.doesNotMatch(app.text, /昨日旧错误/)
  assert.equal(app.find((node) => node.props?.['aria-label'] === '账号0的签到失败原因'), undefined)
  checkinButton(app).props.onClick(); await app.flush()
  const summaryText = app.textOf(app.find((node) => node.props?.className === 'dbd-flash dbd-flash-error'))
  assert.ok(summaryText.includes('长'.repeat(160) + '…'))
  assert.equal(summaryText.includes('长'.repeat(161)), false)
  assert.match(summaryText, /网络异常 请检查代理/)
  assert.match(summaryText, /未返回失败原因，请在豆包官方页面检查/)
  assert.match(summaryText, /其余原因请查看对应账号行/)
  assert.doesNotMatch(summaryText, /第四条原因|第五条原因/)
})

test('composer keeps refresh, switching and settings while exposing no check-in action or per-account check-in history', async () => {
  const state = { ...manualCheckinState(), autoCheckin: true }
  state.accounts[1].checkin = { date: checkinDay(), status: 'error', message: '今日未签到' }
  let openedSettings = 0
  const app = pageHarness(async (path, options) => {
    if (path === '/state') return structuredClone(state)
    if (path === '/quota') return { accountId: state.activeAccountId, quota: state.accounts.find((account) => account.id === state.activeAccountId).quota }
    if (path === '/quotas/refresh') { state.accounts[0].quota.available = 33; return { ...structuredClone(state), errors: {} } }
    if (path === '/accounts/activate') { state.activeAccountId = JSON.parse(options.body).id; return { ok: true } }
    throw new Error(path)
  }, null, (ui) => ui.ComposerAccountChip({ useProjection: () => ({ next: { provider: 'doubao' } }), openSettings: () => { openedSettings++ } }))
  onTestFinished(() => app.unmount())
  await app.flush()
  app.find((node) => node.props?.['aria-haspopup'] === 'dialog').props.onClick(); await app.flush()
  assert.equal(checkinButton(app), undefined)
  assert.equal(app.find((node) => node.type?.name === 'CheckinButton'), undefined)
  assert.doesNotMatch(app.text, /签到/)
  await app.find((node) => node.props?.['aria-label'] === '刷新所有账号积分').props.onClick(); await app.flush()
  assert.match(app.text, /积分 33/)
  await app.find((node) => node.props?.['aria-label'] === '切换账号 — 备用账号').props.onClick(); await app.flush()
  assert.match(app.text, /积分 40/)
  const poll = [...app.timers.values()].find((timer) => timer.ms === 60_000)
  await poll.fn(); await app.flush()
  assert.doesNotMatch(app.text, /签到/)
  app.find((node) => node.props?.className === 'dbd-credit-manage').props.onClick()
  assert.equal(openedSettings, 1)
  assert.equal(app.requests.filter((call) => call.path.startsWith('/checkin')).length, 0)
})

test.each([1, 2])('unified check-in supports %i account(s), blocks concurrent actions, preserves model drafts and applies confirmed balances', async (count) => {
  const state = manualCheckinState()
  state.accounts = state.accounts.slice(0, count)
  let finishCheckin
  const app = pageHarness(async (path, options) => {
    if (path === '/state') return structuredClone(state)
    if (path === '/quota') return { accountId: 'a', quota: structuredClone(state.accounts[0].quota) }
    if (path === '/checkin/all') {
      assert.deepEqual(JSON.parse(options.body), {})
      return new Promise((resolve) => { finishCheckin = resolve })
    }
    throw new Error(`unexpected request ${path}`)
  })
  onTestFinished(() => app.unmount())
  await app.flush(); await app.clickTab('模型')
  app.find((node) => node.props?.['aria-label'] === '启用 Example').props.onChange({ target: { checked: false } })
  await app.flush(); await app.clickTab('账号')
  const readsBefore = app.requests.filter((call) => call.path === '/state').length
  const click = checkinButton(app).props.onClick
  click(); await app.flush()
  assert.equal(checkinButton(app).props.disabled, true)
  assert.equal(app.textOf(checkinButton(app)), '逐个签到中…')
  await click()
  assert.equal(app.confirmations.length, 0)
  const refresh = app.button('刷新额度')
  assert.equal(refresh.props.disabled, true)
  await refresh.props.onClick()
  if (count > 1) {
    const switchButton = accountSwitchButton(app, '备用账号')
    assert.equal(switchButton.props.disabled, true)
    await switchButton.props.onClick()
  }
  const checkin = { date: checkinDay(), status: 'success', message: '签到成功。', reward: 20 }
  const result = structuredClone(state)
  result.accounts[0].quota.available = 40
  result.accounts[0].checkin = checkin
  finishCheckin({ ...result, results: result.accounts.map((account) => ({ accountId: account.id, ok: true, checkin })) })
  await app.flush()
  assert.equal(app.requests.filter((call) => call.path === '/checkin/all').length, 1)
  assert.equal(app.requests.filter((call) => call.path === '/checkin').length, 0)
  assert.equal(app.requests.filter((call) => call.path === '/accounts/activate' || call.path === '/quotas/refresh').length, 0)
  assert.equal(app.requests.filter((call) => call.path === '/state').length, readsBefore)
  assert.match(quotaText(app), /40/)
  assert.match(app.text, new RegExp(`新增领取 ${count} 个`))
  assert.equal(Boolean(checkinButton(app).props.disabled), false)
  await app.clickTab('模型')
  assert.equal(app.find((node) => node.props?.['aria-label'] === '启用 Example').props.checked, false)
})

test('unified check-in bypasses confirm even when its fallback would decline and starts exactly one batch immediately', async () => {
  const state = manualCheckinState()
  const app = pageHarness(async (path) => {
    if (path === '/state') return structuredClone(state)
    if (path === '/quota') return { accountId: 'a', quota: state.accounts[0].quota }
    if (path === '/checkin/all') return { ...structuredClone(state), results: state.accounts.map((account) => ({ accountId: account.id, ok: true, checkin: { status: 'already' } })) }
    throw new Error(`unexpected request ${path}`)
  }, null, undefined, { confirm: false })
  onTestFinished(() => app.unmount())
  await app.flush()
  checkinButton(app).props.onClick()
  assert.equal(app.requests.filter((call) => call.path === '/checkin/all').length, 1, 'the click must immediately dispatch the batch request')
  await app.flush()
  assert.equal(app.confirmations.length, 0)
  assert.equal(app.requests.filter((call) => call.path.startsWith('/checkin')).length, 1)
  assert.match(app.text, /今日已签到 2 个/)
  assert.equal(Boolean(checkinButton(app).props.disabled), false)
  assert.equal(Boolean(app.button('刷新额度').props.disabled), false)
})

test.each(['failed', 'unavailable'])('unified check-in %s keeps cached balances and permits another explicit immediate attempt', async (outcome) => {
  const state = manualCheckinState()
  const app = pageHarness(async (path) => {
    if (path === '/state') return structuredClone(state)
    if (path === '/quota') return { accountId: 'a', quota: structuredClone(state.accounts[0].quota) }
    if (path === '/checkin/all') {
      if (outcome === 'failed') return { ok: false, error: '豆包尚未确认签到及奖励结果，请稍后重试。' }
      const checkin = { date: checkinDay(), status: 'unavailable', message: '当前账号暂无可领取的签到活动。' }
      return { ...structuredClone(state), results: state.accounts.map((account) => ({ accountId: account.id, ok: true, checkin })) }
    }
    throw new Error(path)
  })
  onTestFinished(() => app.unmount())
  await app.flush(); await checkinButton(app).props.onClick(); await app.flush()
  assert.match(quotaText(app), /20/)
  assert.match(app.text, outcome === 'failed' ? /豆包尚未确认签到及奖励结果/ : /无可领取活动 2 个/)
  assert.doesNotMatch(app.text, /本次获得/)
  assert.equal(Boolean(checkinButton(app).props.disabled), false)
  if (outcome === 'failed') assert.ok(app.find((node) => node.props?.role === 'alert'))
  await checkinButton(app).props.onClick(); await app.flush()
  assert.equal(app.confirmations.length, 0)
  assert.equal(app.requests.filter((call) => call.path === '/checkin/all').length, 2)
  assert.equal(app.requests.filter((call) => call.path === '/checkin' || call.path === '/checkin/settings').length, 0)
})

test('single-signer composer labels its refresh as current-account credits', async () => {
  const state = { ...manualCheckinState(), accountSwitchSupported: false }
  const app = pageHarness(async path => {
    if (path === '/state') return structuredClone(state)
    if (path === '/quota') return { accountId: 'a', quota: structuredClone(state.accounts[0].quota) }
    throw new Error(path)
  }, null, ui => ui.ComposerAccountChip({ useProjection: () => ({ next: { provider: 'doubao' } }) }))
  onTestFinished(() => app.unmount()); await app.flush()
  app.find(node => node.props?.['aria-haspopup'] === 'dialog').props.onClick(); await app.flush()
  const refresh = app.find(node => node.props?.['aria-label'] === '刷新当前账号积分')
  assert.ok(refresh)
  assert.equal(refresh.props.title, '刷新当前账号积分')
  assert.equal(app.find(node => node.props?.['aria-label'] === '刷新所有账号积分'), undefined)
})

test('composer survives leaving and returning to Doubao during a pending quota refresh without exposing check-in controls', async () => {
  const state = manualCheckinState()
  let provider = 'doubao', finishRefresh
  const app = pageHarness(async (path) => {
    if (path === '/state') return structuredClone(state)
    if (path === '/quota') return { accountId: 'a', quota: structuredClone(state.accounts[0].quota) }
    if (path === '/quotas/refresh') return new Promise((resolve) => { finishRefresh = resolve })
    throw new Error(path)
  }, null, (ui) => ui.ComposerAccountChip({ useProjection: () => ({ next: { provider } }) }))
  onTestFinished(() => app.unmount())
  const open = async () => { app.find((node) => node.props?.['aria-haspopup'] === 'dialog').props.onClick(); await app.flush() }
  await app.flush(); await open()
  const refresh = () => app.find((node) => node.props?.['aria-label'] === '刷新所有账号积分')
  const pending = refresh().props.onClick(); await app.flush()
  assert.equal(refresh().props.disabled, true)
  provider = 'other-provider'; app.rerender(); await app.flush()
  assert.equal(app.find((node) => node.props?.['aria-haspopup'] === 'dialog'), undefined)
  provider = 'doubao'; app.rerender(); await app.flush(); await open()
  assert.equal(refresh().props.disabled, true)
  state.accounts[0].quota.available = 40
  finishRefresh(structuredClone(state)); await pending; await app.flush()
  assert.equal(refresh().props.disabled, false)
  assert.doesNotMatch(app.text, /签到/)
  assert.equal(app.requests.filter((call) => call.path.startsWith('/checkin')).length, 0)
})

test.each(['unmount', 'another provider', 'leave and return'])('a late composer account activation after %s never starts an obsolete state read', async (transition) => {
  const state = manualCheckinState()
  let provider = 'doubao', finishActivation
  const app = pageHarness(async (path, options) => {
    if (path === '/state') return structuredClone(state)
    if (path === '/quota') return { accountId: state.activeAccountId, quota: structuredClone(state.accounts.find((account) => account.id === state.activeAccountId)?.quota) }
    if (path === '/accounts/activate') {
      assert.equal(JSON.parse(options.body).id, 'b')
      return new Promise((resolve) => { finishActivation = resolve })
    }
    throw new Error(path)
  }, null, (ui) => ui.ComposerAccountChip({ useProjection: () => ({ next: { provider } }) }))
  onTestFinished(() => app.unmount())
  await app.flush()
  app.find((node) => node.props?.['aria-haspopup'] === 'dialog').props.onClick(); await app.flush()
  const activate = app.find((node) => node.props?.className === 'dbd-credit-switch' && node.props['aria-label'] === '切换账号 — 备用账号')
  assert.ok(activate)
  const pending = activate.props.onClick(); await app.flush()
  assert.equal(typeof finishActivation, 'function')
  if (transition === 'unmount') app.unmount()
  else {
    provider = 'other'; app.rerender(); await app.flush()
    if (transition === 'leave and return') { provider = 'doubao'; app.rerender(); await app.flush() }
  }
  const reads = app.requests.filter((call) => call.path === '/state' || call.path === '/quota').length
  state.activeAccountId = 'b'
  finishActivation({ ok: true }); await pending; await app.flush()
  assert.equal(app.requests.filter((call) => call.path === '/state' || call.path === '/quota').length, reads)
  if (transition === 'leave and return') assert.equal(app.find((node) => node.props?.['aria-haspopup'] === 'dialog').props['aria-expanded'], false)
})

test.each(['success', 'already'])('unified check-in remains explicitly available across the Beijing day boundary after %s without automatic claims', async (status) => {
  let time = Date.parse('2030-02-01T15:59:59.000Z')
  class ClockDate extends Date { static now() { return time } }
  const state = manualCheckinState()
  state.autoCheckin = true
  state.accounts[0].checkin = { date: '2030-02-01', status }
  const app = pageHarness(async (path) => {
    if (path === '/state') return structuredClone(state)
    if (path === '/quota') return { accountId: 'a', quota: state.accounts[0].quota }
    throw new Error(`unexpected automatic action ${path}`)
  }, null, undefined, { Date: ClockDate })
  onTestFinished(() => app.unmount())
  await app.flush()
  assert.equal(Boolean(checkinButton(app).props.disabled), false)
  time = Date.parse('2030-02-01T16:00:00.000Z')
  const poll = [...app.timers.values()].find((timer) => timer.ms === 60_000)
  await poll.fn(); await app.flush()
  assert.equal(Boolean(checkinButton(app).props.disabled), false)
  assert.equal(app.requests.filter((call) => call.path.startsWith('/checkin')).length, 0)
})

test.each(['quota refresh', 'account rename', 'account import', 'account auto-switch', 'account pool membership', 'automatic check-in', 'model test', 'activity refresh'].flatMap((action) => ['none', 'existing', 'pending'].map((draft) => ({ action, draft }))))('$action state refresh adopts remote models with $draft local draft', async ({ action, draft }) => {
  const state = loggedInModels([{ ...model }, { ...model, id: 'second', name: 'Second' }])
  if (action === 'automatic check-in') state.checkinEnabled = true
  if (action === 'account pool membership') { state.autoSwitch = true; state.accountPoolIds = ['a']; state.accounts.push({ id: 'b', label: '备用账号' }) }
  let holdRefresh = false, finishRefresh
  const response = () => ({ ...structuredClone(state), added: 1, updated: 0, failed: 0, results: [] })
  const app = pageHarness(async (path) => {
    if (path === '/state' || path === '/accounts/import-file' || path === '/quotas/refresh' || path === '/accounts/auto-switch' || path === '/checkin/settings') {
      if (holdRefresh) return new Promise((resolve) => { finishRefresh = () => { holdRefresh = false; resolve(response()) } })
      return response()
    }
    if (path === '/quota') return { accountId: 'a', quota: { windows: [] } }
    if (path === '/accounts/save') return { ok: true }
    if (path === '/models/test') return { ok: true, latencyMs: 5 }
    throw new Error(path)
  })
  onTestFinished(() => app.unmount())
  await app.flush(); await app.clickTab('模型')
  const editDraft = () => app.find((node) => node.props?.['aria-label'] === '启用 Second').props.onChange({ target: { checked: false } })
  if (draft === 'existing') { editDraft(); await app.flush() }
  state.models = [{ ...model, enabled: false, contextWindow: 81920 }, { ...model, id: 'second', name: 'Second' }, { ...model, id: 'new', name: 'New model' }]
  holdRefresh = true
  const pending = (async () => {
    if (action === 'model test') return modelTestButton(app, 'Example').props.onClick()
    if (action === 'activity refresh') { await app.clickTab('活动记录'); return app.button('刷新').props.onClick() }
    await app.clickTab('账号')
    if (action === 'quota refresh') return app.button('刷新额度').props.onClick()
    if (action === 'account auto-switch') return accountAutoSwitch(app).props.onClick()
    if (action === 'automatic check-in') return autoCheckinSwitch(app).props.onClick()
    if (action === 'account pool membership') return accountPoolMember(app, '备用账号').props.onChange({ target: { checked: true } })
    if (action === 'account rename') {
      app.find((node) => node.props?.['aria-label'] === '修改名称 主账号').props.onClick(); await app.flush()
      return app.find((node) => node.type?.name === 'AccountForm').props.onSave({ id: 'a', label: '新名称' }, assert.fail)
    }
    const target = { files: [accountBackupFile(accountBackupFixture())], value: 'fixture.json' }
    return accountBackupInput(app).props.onChange({ target, currentTarget: target })
  })()
  await app.flush(); await app.flush(); await app.flush()
  assert.equal(typeof finishRefresh, 'function', 'the state response must remain pending while local edits are considered')
  if (draft === 'pending') { await app.clickTab('模型'); editDraft(); await app.flush() }
  finishRefresh(); await pending; await app.flush(); await app.clickTab('模型')
  const assertCatalog = () => {
    assert.equal(app.find((node) => node.props?.['aria-label'] === '启用 Example').props.checked, draft !== 'none')
    assert.equal(app.find((node) => node.props?.['aria-label'] === '启用 Second').props.checked, draft === 'none')
    assert.equal(!!app.find((node) => node.props?.['aria-label'] === '启用 New model'), draft === 'none')
    assert.equal(app.button('保存模型配置').props.disabled, draft === 'none')
  }
  assertCatalog()
  const poll = [...app.timers.values()].find((timer) => timer.ms === 60_000)
  await poll.fn(); await app.flush(); assertCatalog()
  if (draft !== 'none') {
    app.button('放弃修改').props.onClick(); await app.flush()
    assert.equal(app.find((node) => node.props?.['aria-label'] === '启用 Example').props.checked, false)
    assert.ok(app.find((node) => node.props?.['aria-label'] === '启用 New model'))
    assert.equal(app.button('保存模型配置').props.disabled, true)
  }
})

test('background state polling adopts updated models when there is no local draft', async () => {
  const state = { ...workState(), models: [{ ...model }] }
  const app = pageHarness(async (path) => {
    assert.equal(path, '/state')
    return structuredClone(state)
  })
  onTestFinished(() => app.unmount())
  await app.flush(); await app.clickTab('模型')
  assert.equal(app.button('保存模型配置').props.disabled, true)
  state.models = [{ ...model, enabled: false, maxTokens: 4096 }, { ...model, id: 'new', name: 'New model' }]
  const poll = [...app.timers.values()].find((timer) => timer.ms === 60_000)
  await poll.fn(); await app.flush()
  assert.equal(app.find((node) => node.props?.['aria-label'] === '启用 Example').props.checked, false)
  assert.ok(app.find((node) => node.props?.['aria-label'] === '启用 New model'))
  assert.equal(app.button('保存模型配置').props.disabled, true)
  assert.equal(app.button('放弃修改').props.disabled, true)
})

test('background state polling preserves a draft edited while its response is pending', async () => {
  const state = { ...workState(), models: [{ ...model }] }
  let resolveRefresh, stalled = false
  const app = pageHarness(async (path) => {
    assert.equal(path, '/state')
    if (stalled) return new Promise((resolve) => { resolveRefresh = resolve })
    return structuredClone(state)
  })
  onTestFinished(() => app.unmount())
  await app.flush(); await app.clickTab('模型')
  stalled = true
  const poll = [...app.timers.values()].find((timer) => timer.ms === 60_000)
  const pending = poll.fn(); await app.flush()
  app.find((node) => node.props?.['aria-label'] === '启用 Example').props.onChange({ target: { checked: false } }); await app.flush()
  state.models = [{ ...model, maxTokens: 4096 }, { ...model, id: 'new', name: 'New model' }]
  resolveRefresh(structuredClone(state)); await pending; await app.flush()
  assert.equal(app.find((node) => node.props?.['aria-label'] === '启用 Example').props.checked, false)
  assert.equal(app.find((node) => node.props?.['aria-label'] === '启用 New model'), undefined)
  assert.equal(app.button('保存模型配置').props.disabled, false)
  app.button('放弃修改').props.onClick(); await app.flush()
  assert.equal(app.find((node) => node.props?.['aria-label'] === '启用 Example').props.checked, true)
  assert.ok(app.find((node) => node.props?.['aria-label'] === '启用 New model'))
  assert.equal(app.button('保存模型配置').props.disabled, true)
})

test('background state polling never resumes legacy auto check-in, preserves model drafts and aborts reads on unmount', async () => {
  const state = { ...workState(), autoCheckin: true, models: [{ ...model }], accounts: [{ id: 'a', label: '主账号', quota: { available: 20, windows: [] } }], activeAccountId: 'a' }
  let stalled = false, signal, finish
  const app = pageHarness(async (path, options) => {
    if (path === '/state' && stalled) { signal = options.signal; return new Promise((resolve) => { finish = resolve }) }
    if (path === '/state') return structuredClone(state)
    if (path === '/quota') return { accountId: 'a', quota: state.accounts[0].quota }
    throw new Error(path)
  })
  await app.flush(); await app.clickTab('模型')
  app.find((node) => node.props?.['aria-label'] === '启用 Example').props.onChange({ target: { checked: false } }); await app.flush()
  state.accounts[0].quota.available = 99
  state.accounts[0].checkin = { date: '2026-11-29', status: 'success', reward: 20 }
  const poll = [...app.timers.values()].find((timer) => timer.ms === 60_000)
  assert.ok(poll)
  await poll.fn(); await app.flush(); await app.clickTab('账号')
  assert.match(quotaText(app), /99/)
  assert.equal(checkinButton(app), undefined, 'a legacy auto-check-in flag must not reveal a check-in control without the capability flag')
  assert.equal(app.find((node) => node.type === 'input' && /签到/.test(node.props?.['aria-label'] || '')), undefined)
  await app.clickTab('模型')
  assert.equal(app.find((node) => node.props?.['aria-label'] === '启用 Example').props.checked, false)
  stalled = true
  const pending = poll.fn(); await app.flush()
  assert.equal(signal.aborted, false)
  app.unmount()
  assert.equal(signal.aborted, true)
  assert.equal(app.timers.size, 0)
  finish(structuredClone(state)); await pending
  assert.equal(app.requests.filter((call) => call.path.startsWith('/checkin')).length, 0)
})

test.each(['idle', 'starting', 'waiting'])('account pages omit native desktop reading and never request it while login is %s', async (loginState) => {
  const app = modelPageHarness({ ...workState(), login: { state: loginState } })
  onTestFinished(() => app.unmount()); await app.flush()
  assert.equal(app.button('从豆包客户端读取'), undefined)
  assert.equal(app.find((node) => node.props?.['aria-label'] === '本机豆包登录'), undefined)
  assert.ok(app.button('添加账号'))
  assert.ok(app.button('导入'))
  assert.ok(app.button('导出全部'))
  for (const tab of ['模型', '活动记录', '诊断', '账号']) await app.clickTab(tab)
  assert.equal(app.button('从豆包客户端读取'), undefined)
  assert.equal(app.requests.some((call) => call.path.startsWith('/login/local/')), false)
})
test('historical locally sourced accounts remain visible and manageable after native reading is removed', async () => {
  const account = { id: 'historical-local', label: '历史客户端账号', source: 'local', sessionHint: '已保存' }
  const state = { ...workState(), accounts: [account, { id: 'browser', label: '浏览器账号', source: 'browser' }], activeAccountId: 'browser' }
  const app = modelPageHarness(state, (path, options) => {
    const data = JSON.parse(options.body)
    if (path === '/accounts/activate') { assert.equal(data.id, account.id); state.activeAccountId = account.id; return { ok: true } }
    if (path === '/accounts/remove') { assert.equal(data.id, account.id); state.accounts = state.accounts.filter((row) => row.id !== account.id); state.activeAccountId = 'browser'; return { ok: true } }
    assert.fail(`unexpected ${path}`)
  })
  onTestFinished(() => app.unmount()); await app.flush()
  assert.match(app.text, /历史客户端账号|本机读取/)
  assert.equal(app.button('从豆包客户端读取'), undefined)
  assert.equal(app.find((node) => /^导出账号 /.test(node.props?.['aria-label'] || '')), undefined)
  assert.ok(app.button('导出全部'))
  app.find((node) => node.props?.['aria-label'] === '修改名称 历史客户端账号').props.onClick(); await app.flush()
  const form = app.find((node) => node.type?.name === 'AccountForm')
  assert.equal(form.props.account.id, account.id)
  form.props.onClose(); await app.flush()
  await accountSwitchButton(app, '历史客户端账号').props.onClick(); await app.flush()
  assert.equal(state.activeAccountId, account.id)
  await app.find((node) => node.props?.['aria-label'] === '移除账号 历史客户端账号').props.onClick(); await app.flush()
  assert.equal(state.accounts.some((row) => row.id === account.id), false)
  assert.doesNotMatch(app.text, /历史客户端账号/)
  assert.equal(app.requests.some((call) => call.path.startsWith('/login/local/')), false)
})


test.each(['check', 'refresh'])('%s updates each account allowance and ignores an older pending quota read', async (action) => {
  const state = manualCheckinState()
  state.accounts[0].quota.updatedAt = '2026-12-01T01:00:00.000Z'
  state.accounts[1].quota.updatedAt = '2026-12-01T01:00:00.000Z'
  let finishOldQuota, initialQuota = true
  const refreshedAt = '2026-12-01T02:00:00.000Z'
  const app = pageHarness(async (path, options) => {
    if (path === '/state') return structuredClone(state)
    if (path === '/quota') {
      if (initialQuota) { initialQuota = false; return new Promise((resolve) => { finishOldQuota = resolve }) }
      return { accountId: state.activeAccountId, quota: structuredClone(state.accounts.find((account) => account.id === state.activeAccountId).quota) }
    }
    if (path === '/accounts/activate') { state.activeAccountId = JSON.parse(options.body).id; return { ok: true } }
    if (path === '/accounts/check' || path === '/quotas/refresh') {
      for (const [index, account] of state.accounts.entries()) account.quota = {
        available: index === 0 ? 55 : 88, planName: index === 0 ? '主账号工作套餐' : '备用账号工作套餐', updatedAt: refreshedAt,
        windows: [{ name: '套餐积分', remaining: index === 0 ? 55 : 88, total: 100, unit: '积分' }],
      }
      return path === '/accounts/check' ? { ok: true, checks: [] } : { ...structuredClone(state), errors: {} }
    }
    throw new Error(path)
  })
  onTestFinished(() => app.unmount())
  await app.flush()
  assert.equal(typeof finishOldQuota, 'function')
  await app.button(action === 'check' ? '检查全部账号' : '刷新额度').props.onClick(); await app.flush()
  assert.match(quotaText(app), /55/)
  assert.match(quotaText(app), /缓存.*更新于/)
  assert.match(quotaText(app), /工作套餐/)
  assert.match(quotaText(app), /套餐积分/)
  assert.match(quotaText(app, 'a'), /积分55/)
  assert.match(quotaText(app, 'b'), /积分88/)
  assert.match(quotaText(app, 'a'), /主账号工作套餐.*55 \/ 100 积分/)
  assert.match(quotaText(app, 'b'), /备用账号工作套餐.*88 \/ 100 积分/)
  assert.doesNotMatch(quotaText(app, 'a'), /备用账号工作套餐|88 \/ 100/)
  assert.doesNotMatch(quotaText(app, 'b'), /主账号工作套餐|55 \/ 100/)
  assert.match(quotaText(app, 'b'), /缓存.*更新于/)
  finishOldQuota({ accountId: 'a', quota: { available: 999999, windows: [], updatedAt: '2026-12-01T01:00:00.000Z' } }); await app.flush()
  assert.match(quotaText(app), /55/)
  assert.doesNotMatch(quotaText(app), /999,999/)
  assert.match(quotaText(app, 'b'), /积分88/)
  await accountSwitchButton(app, '备用账号').props.onClick(); await app.flush()
  assert.match(quotaText(app), /88/)
  assert.match(quotaText(app), /缓存.*更新于/)
  assert.match(quotaText(app, 'a'), /积分55/)
  assert.equal(app.requests.filter((call) => call.path === '/quota/refresh').length, 0)
})

test('prototype enabled-only switch exposes its state and preserves unsaved edits', async () => {
  const state = loggedInModels([
    { ...model, id: 'plain', name: '普通模型' },
    { ...model, id: 'reasoning', name: '推理模型', reasoning: true },
    { ...model, id: 'disabled', name: '未启用模型', enabled: false },
  ])
  const app = modelPageHarness(state)
  onTestFinished(() => app.unmount())
  await app.flush(); await app.clickTab('模型')
  const filter = () => app.find((node) => node.props?.role === 'switch' && node.props?.['aria-label'] === '仅显示已启用模型')
  assert.ok(filter())
  assert.equal(filter().props['aria-checked'], false)
  assert.equal(app.find((node) => node.type === 'select' && node.props?.['aria-label'] === '筛选模型'), undefined)
  selectModelFilter(app, '已启用'); await app.flush()
  assert.equal(filter().props['aria-checked'], true)
  assert.equal(app.find((node) => node.props?.['aria-label'] === '启用 未启用模型'), undefined)
  assert.ok(app.find((node) => node.props?.['aria-label'] === '启用 普通模型'))
  app.find((node) => node.props?.['aria-label'] === '启用 推理模型').props.onChange({ target: { checked: false } }); await app.flush()
  assert.equal(app.find((node) => node.props?.['aria-label'] === '启用 推理模型'), undefined, 'disabling a model removes it from the enabled-only view')
  selectModelFilter(app, '全部模型'); await app.flush()
  assert.equal(filter().props['aria-checked'], false)
  assert.equal(app.find((node) => node.props?.['aria-label'] === '启用 推理模型').props.checked, false)
  assert.ok(app.find((node) => node.props?.['aria-label'] === '启用 未启用模型'))
  assert.equal(Boolean(app.button('保存模型配置').props.disabled), false)
  assert.equal(app.requests.some((call) => call.path === '/models/save'), false)
})


test('opening settings checks all accounts once, adopts health and quota, and keeps manual refresh available', async () => {
  const state = manualCheckinState()
  const now = Date.parse('2026-12-03T04:00:00.000Z')
  class ClockDate extends Date { static now() { return now } }
  const app = modelPageHarness(state, (path) => {
    assert.equal(path, '/accounts/check')
    for (const account of state.accounts) {
      account.health = { state: 'available', checkedAt: new Date(now).toISOString() }
      account.quota = { available: 321, windows: [] }
      account.checkinCheck = { date: checkinDay(now), checkedAt: new Date(now).toISOString(), status: 'pending' }
    }
    return { ok: true, checks: [] }
  }, { Date: ClockDate })
  onTestFinished(() => app.unmount())
  await app.flush()
  assert.equal(app.requests.filter(call => call.path === '/accounts/check').length, 1)
  assert.match(app.text, /登录有效/)
  assert.doesNotMatch(app.text, /尚未检查|未检查/)
  assert.match(quotaText(app, 'a'), /321/)
  assert.match(quotaText(app, 'b'), /321/)
  app.rerender(); await app.flush()
  await app.clickTab('模型'); await app.clickTab('账号')
  assert.equal(app.requests.filter(call => call.path === '/accounts/check').length, 1)
  await app.button('检查全部账号').props.onClick(); await app.flush()
  assert.equal(app.requests.filter(call => call.path === '/accounts/check').length, 2)
  assert.deepEqual(app.requests.filter(call => call.path === '/accounts/check').map(call => JSON.parse(call.options.body)), [{ automatic: true }, {}])
  assert.equal(app.requests.some(call => call.path.startsWith('/checkin')), false)
  app.unmount()
  const reopened = modelPageHarness(state, () => { assert.fail('a fresh check must survive remount') }, { Date: ClockDate })
  onTestFinished(() => reopened.unmount()); await reopened.flush()
  assert.equal(reopened.requests.some(call => call.path === '/accounts/check'), false)
  assert.match(reopened.text, /登录有效/)
})

test.each([
  ['just checked', 0, false],
  ['one millisecond before expiry', 24 * 60 * 60 * 1000 - 1, false],
  ['exactly twenty-four hours', 24 * 60 * 60 * 1000, true],
  ['older than twenty-four hours', 24 * 60 * 60 * 1000 + 1, true],
])('opening settings applies the per-account rolling interval: %s', async (_label, age, expected) => {
  const now = Date.parse('2026-12-03T04:00:00.000Z')
  class ClockDate extends Date { static now() { return now } }
  const state = manualCheckinState()
  for (const account of state.accounts) {
    account.health = { state: 'available', checkedAt: new Date(now).toISOString() }
    account.checkinCheck = { date: checkinDay(now), checkedAt: new Date(now).toISOString(), status: 'pending' }
  }
  state.accounts[1].health.checkedAt = new Date(now - age).toISOString()
  const app = modelPageHarness(state, (path, options) => {
    assert.equal(path, '/accounts/check')
    assert.deepEqual(JSON.parse(options.body), { automatic: true })
    return { ok: true, checks: [] }
  }, { Date: ClockDate })
  onTestFinished(() => app.unmount()); await app.flush()
  assert.equal(app.requests.filter(call => call.path === '/accounts/check').length, expected ? 1 : 0)
})

test.each([
  ['future timestamp', { state: 'available', checkedAt: '2026-12-03T04:00:00.001Z' }],
  ['invalid timestamp', { state: 'available', checkedAt: 'not-a-time' }],
  ['unknown result', { state: 'unknown', checkedAt: '2026-12-03T04:00:00.000Z' }],
  ['missing timestamp', { state: 'available' }],
  ['missing result', undefined],
])('opening settings checks an account with %s even when another result is fresh', async (_label, health) => {
  const now = Date.parse('2026-12-03T04:00:00.000Z')
  class ClockDate extends Date { static now() { return now } }
  const state = manualCheckinState()
  for (const account of state.accounts) account.checkinCheck = { date: checkinDay(now), checkedAt: new Date(now).toISOString(), status: 'pending' }
  state.accounts[0].health = { state: 'available', checkedAt: new Date(now).toISOString() }
  state.accounts[1].health = health
  const app = modelPageHarness(state, (path, options) => {
    assert.equal(path, '/accounts/check')
    assert.deepEqual(JSON.parse(options.body), { automatic: true })
    return { ok: true, checks: [] }
  }, { Date: ClockDate })
  onTestFinished(() => app.unmount()); await app.flush()
  assert.equal(app.requests.filter(call => call.path === '/accounts/check').length, 1)
})

test.each(['available', 'credentials', 'network', 'error', 'rate_limited'])('a recent %s result skips automatic rechecks but allows manual checks', async healthState => {
  const now = Date.parse('2026-12-03T04:00:00.000Z')
  class ClockDate extends Date { static now() { return now } }
  const state = manualCheckinState()
  for (const account of state.accounts) {
    account.health = { state: healthState, checkedAt: new Date(now - 60 * 60 * 1000).toISOString() }
    account.checkinCheck = { date: checkinDay(now), checkedAt: new Date(now).toISOString(), status: healthState === 'available' ? 'pending' : 'error' }
  }
  const app = modelPageHarness(state, (path, options) => {
    assert.equal(path, '/accounts/check')
    assert.deepEqual(JSON.parse(options.body), {})
    return { ok: true, checks: [] }
  }, { Date: ClockDate })
  onTestFinished(() => app.unmount()); await app.flush()
  assert.equal(app.requests.some(call => call.path === '/accounts/check'), false)
  assert.equal(Boolean(app.button('检查全部账号').props.disabled), false)
  await app.button('检查全部账号').props.onClick(); await app.flush()
  assert.equal(app.requests.filter(call => call.path === '/accounts/check').length, 1)
  app.unmount()
  const reopened = modelPageHarness(state, () => { assert.fail('recent failed results must not trigger automatic retries') }, { Date: ClockDate })
  onTestFinished(() => reopened.unmount()); await reopened.flush()
  assert.equal(reopened.requests.some(call => call.path === '/accounts/check'), false)
})

test.each(['missing status', 'yesterday query', 'yesterday claim'])('Beijing midnight triggers a check with fresh health and %s, then reuses today’s result', async previous => {
  const beforeMidnight = Date.parse('2026-12-02T15:59:59.999Z'), now = beforeMidnight + 1
  class ClockDate extends Date { static now() { return now } }
  const state = manualCheckinState()
  for (const account of state.accounts) {
    account.health = { state: 'available', checkedAt: new Date(beforeMidnight).toISOString() }
    if (previous === 'yesterday query') account.checkinCheck = { date: checkinDay(beforeMidnight), checkedAt: new Date(beforeMidnight).toISOString(), status: 'already' }
    if (previous === 'yesterday claim') account.checkin = { date: checkinDay(beforeMidnight), checkedAt: new Date(beforeMidnight).toISOString(), status: 'success' }
  }
  const app = modelPageHarness(state, (path, options) => {
    assert.equal(path, '/accounts/check')
    assert.deepEqual(JSON.parse(options.body), { automatic: true })
    for (const account of state.accounts) account.checkinCheck = { date: checkinDay(now), checkedAt: new Date(now).toISOString(), status: 'pending' }
    return { ok: true, checks: [] }
  }, { Date: ClockDate })
  onTestFinished(() => app.unmount()); await app.flush()
  assert.equal(app.requests.filter(call => call.path === '/accounts/check').length, 1)
  assert.equal(state.accounts[0].health.checkedAt, new Date(beforeMidnight).toISOString(), 'refreshing daily check-in status must not require expiring health')
  assert.match(app.text, /今日未签/)
  assert.equal(app.requests.some(call => call.path.startsWith('/checkin')), false)
  app.unmount()
  const reopened = modelPageHarness(state, () => { assert.fail('today’s queried status must survive remount') }, { Date: ClockDate })
  onTestFinished(() => reopened.unmount()); await reopened.flush()
  assert.equal(reopened.requests.some(call => call.path === '/accounts/check'), false)
})

test('a confirmed claim today supplies check-in status when health is fresh and no query was saved', async () => {
  const now = Date.parse('2026-12-03T04:00:00.000Z')
  class ClockDate extends Date { static now() { return now } }
  const state = manualCheckinState()
  for (const account of state.accounts) {
    account.health = { state: 'available', checkedAt: new Date(now).toISOString() }
    account.checkin = { date: checkinDay(now), checkedAt: new Date(now).toISOString(), status: 'success' }
  }
  const app = modelPageHarness(state, () => { assert.fail('confirmed daily claims do not require an automatic query') }, { Date: ClockDate })
  onTestFinished(() => app.unmount()); await app.flush()
  assert.equal(app.requests.some(call => call.path === '/accounts/check'), false)
  assert.match(app.text, /今日已签/)
})

test('opening settings without accounts skips checking, and closing cancels a pending opening check', async () => {
  const empty = modelPageHarness(workState())
  await empty.flush()
  assert.equal(empty.requests.some(call => call.path === '/accounts/check'), false)
  empty.unmount()
  let signal, finish
  const app = modelPageHarness(manualCheckinState(), (path, options) => {
    assert.equal(path, '/accounts/check')
    signal = options.signal
    return new Promise(resolve => { finish = resolve })
  })
  await app.flush()
  assert.equal(signal.aborted, false)
  assert.equal(app.button('检查全部账号').props.busy, true)
  const reads = app.requests.filter(call => call.path === '/state').length
  app.unmount()
  assert.equal(signal.aborted, true)
  finish({ ok: true, checks: [] }); await app.flush()
  assert.equal(app.requests.filter(call => call.path === '/state').length, reads)
})

function activityTreeNodes(node, predicate) {
  if (!node || typeof node !== 'object') return []
  return [...(predicate(node) ? [node] : []), ...(node.props?.children || []).flatMap((child) => activityTreeNodes(child, predicate))]
}
function activityPanel(app) { return app.find((node) => node.props?.id === 'dbd-panel-activities') }
function activityRows(app) { return activityTreeNodes(activityPanel(app), (node) => node.props?.className === 'dbd-activity-event') }
function activityRow(app, id) { return activityRows(app).find((node) => node.props['data-activity-id'] === id) }
function activityOnlyErrorsSwitch(app) { return app.find((node) => node.props?.role === 'switch' && node.props?.['aria-label'] === '仅看异常') }
function activityFixture(extra = {}) { return { id: 'activity-one', time: new Date().toISOString(), action: 'models.save', status: 'success', ...extra } }

test('activity details and timestamp tooltip preserve Beijing hours, minutes and seconds', async () => {
  const app = modelPageHarness({ ...workState(), activities: [activityFixture({ time: '2030-02-01T01:02:03.000Z', status: 'error' })] })
  onTestFinished(() => app.unmount())
  await app.flush(); await app.clickTab('活动记录')
  assert.match(app.text, /2030\/2\/1 09:02:03 · 北京时间/)
  const time = app.find((node) => node.type === 'time')
  assert.match(time.props.title, /09:02:03 · 北京时间/)
  assert.equal(app.textOf(time), '09:02')
})

test('successful activity rows including automatic selection stay compact and use only historical account and model metadata', async () => {
  const state = { ...manualCheckinState(), activities: [
    activityFixture({ id: 'tested', action: 'models.test', accountLabel: '历史账号', modelName: '历史模型', detail: 'success-detail-must-stay-hidden', durationMs: 820, source: 'manual' }),
    activityFixture({ id: 'selected', action: 'account.autoswitch', title: '本次请求自动选择备用账号', accountLabel: '历史备用', fromLabel: '历史主号', toLabel: '历史备用', switchReason: '额度不足', requestResult: 'unconfirmed-request-result', detail: 'selection-detail-must-stay-hidden', source: 'auto' }),
    activityFixture({ id: 'legacy', action: 'account.login' }),
  ] }
  const app = modelPageHarness(state)
  onTestFinished(() => app.unmount()); await app.flush(); await app.clickTab('活动记录')
  assert.equal(activityRows(app).length, 3)
  for (const row of activityRows(app)) {
    assert.equal(row.props['data-compact'], true)
    assert.equal(activityTreeNodes(row, (node) => node.type === 'details' || node.type?.name === 'Button' || node.props?.className === 'dbd-activity-description' || node.props?.className === 'dbd-activity-meta').length, 0)
    assert.ok(activityTreeNodes(row, (node) => node.type === 'time').length)
  }
  assert.match(app.textOf(activityRow(app, 'tested')), /历史账号.*历史模型/)
  assert.doesNotMatch(app.textOf(activityRow(app, 'tested')), /820|success-detail|手动操作/)
  assert.match(app.textOf(activityRow(app, 'selected')), /自动选择备用账号.*历史备用/)
  assert.doesNotMatch(app.textOf(activityRow(app, 'selected')), /额度不足|历史主号|自动触发|unconfirmed|selection-detail|查看账号|查看切换经过/)
  assert.doesNotMatch(app.textOf(activityRow(app, 'legacy')), /主账号|备用账号|Example|当前/)
  assert.equal(activityTreeNodes(activityPanel(app), (node) => node.type === 'select' || node.type === 'input' || node.props?.className === 'dbd-activity-count').length, 0)
})

test('failed activity exposes readable cause and full batch details without the removed account-processing buttons', async () => {
  const literal = '<img src=x onerror=private-script>请求未完成'
  const state = { ...workState(), activities: [activityFixture({ id: 'batch', action: 'checkin.manual', category: 'checkin', status: 'error', outcome: 'partial', items: [
    { accountId: 'a', accountLabel: '当时主账号', outcome: 'success', reward: 20, detail: 'successful-child-detail-hidden' },
    { accountId: 'b', accountLabel: '当时备用账号', outcome: 'error', detail: literal, errorCode: 'SESSION_EXPIRED', suggestion: '重新登录后核对签到结果。' },
  ] })] }
  const app = modelPageHarness(state)
  onTestFinished(() => app.unmount()); await app.flush(); await app.clickTab('活动记录')
  const row = activityRow(app, 'batch')
  assert.equal(row.props['data-compact'], false)
  assert.match(app.textOf(row), /部分完成.*当时备用账号：登录已过期，签到未完成/)
  assert.match(app.textOf(row), /共 2 个账号.*新增领取 1.*失败 1/)
  assert.match(app.textOf(row), /错误代码：SESSION_EXPIRED/)
  assert.match(app.textOf(row), /\+20 积分/)
  assert.ok(app.textOf(row).includes(literal), 'failure text remains text in React rather than being interpreted as markup')
  assert.doesNotMatch(app.textOf(row), /successful-child-detail-hidden|演示|检查登录|去账号页处理/)
  assert.equal(activityTreeNodes(row, (node) => node.type === 'img' || node.type === 'script' || node.props?.dangerouslySetInnerHTML).length, 0)
  assert.equal(activityTreeNodes(row, (node) => node.props?.className === 'dbd-activity-child').length, 2)
  assert.ok(app.find((node) => node.type === 'summary' && app.textOf(node) === '查看 2 个账号明细'))
})

test('quota partial batches use quota results rather than check-in titles or invented reward values', async () => {
  const app = modelPageHarness({ ...workState(), activities: [activityFixture({ id: 'quota-partial', category: 'quota', action: 'quota.refresh', status: 'error', outcome: 'partial', items: [
    { accountId: 'a', accountLabel: '账号甲', outcome: 'success', detail: '已刷新', reward: 777 },
    { accountId: 'b', accountLabel: '账号乙', outcome: 'error', detail: '网络连接失败。', errorCode: 'NETWORK_TIMEOUT' },
  ] })] })
  onTestFinished(() => app.unmount()); await app.flush(); await app.clickTab('活动记录')
  const row = activityRow(app, 'quota-partial')
  assert.match(app.textOf(row), /刷新工作额度.*部分完成.*账号乙：网络连接超时，额度未更新/)
  assert.match(app.textOf(row), /共 2 个账号.*成功 1.*失败 1/)
  assert.doesNotMatch(app.textOf(row), /一键签到|自动签到|新增领取|777|演示积分/)
})

test('only-errors activity switch includes partial batches and can return to all results using the same native button control', async () => {
  const state = { ...workState(), activities: [
    activityFixture({ id: 'done' }),
    activityFixture({ id: 'failed', status: 'error' }),
    activityFixture({ id: 'partial', outcome: 'partial', status: 'error', action: 'checkin.auto', category: 'checkin', items: [{ accountLabel: '甲', outcome: 'success' }, { accountLabel: '乙', outcome: 'error' }] }),
    activityFixture({ id: 'legacy-batch-error', status: 'success', outcome: 'success', action: 'quota.refresh', items: [{ accountLabel: '甲', outcome: 'success' }, { accountLabel: '乙', outcome: 'error' }] }),
  ] }
  const app = modelPageHarness(state)
  onTestFinished(() => app.unmount()); await app.flush(); await app.clickTab('活动记录')
  const control = activityOnlyErrorsSwitch(app)
  assert.equal(control.type, 'button'); assert.equal(control.props.type, 'button')
  assert.equal(control.props['aria-checked'], false)
  assert.equal(control.props.onKeyDown, undefined, 'native button keyboard activation must not be doubled by a custom key handler')
  const requestsBefore = app.requests.length
  control.props.onClick(); await app.flush()
  assert.deepEqual(activityRows(app).map((row) => row.props['data-activity-id']), ['failed', 'partial', 'legacy-batch-error'])
  assert.equal(activityOnlyErrorsSwitch(app).props['aria-checked'], true)
  assert.equal(activityTreeNodes(activityRow(app, 'partial'), (node) => node.props?.className === 'dbd-activity-child').length, 2, 'the toggle filters records, not the context inside a partial batch')
  control.props.onClick(); await app.flush()
  assert.equal(activityRows(app).length, 4)
  assert.equal(activityOnlyErrorsSwitch(app).props['aria-checked'], false)
  assert.equal(app.requests.length, requestsBefore, 'a presentation filter must not call any endpoint')
})

test('activity groups use Beijing calendar dates and invalid legacy timestamps remain readable', async () => {
  const now = Date.parse('2026-12-03T00:30:00+08:00')
  class ClockDate extends Date { static now() { return now } }
  const app = modelPageHarness({ ...workState(), activities: [
    activityFixture({ id: 'today', time: '2026-12-02T16:05:00Z' }),
    activityFixture({ id: 'yesterday', time: '2026-12-02T15:55:00Z' }),
    activityFixture({ id: 'bad-time', time: 'legacy-invalid-time', status: 'error' }),
    activityFixture({ id: 'missing-time', time: null }),
  ] }, null, { Date: ClockDate })
  onTestFinished(() => app.unmount()); await app.flush(); await app.clickTab('活动记录')
  const headings = activityTreeNodes(activityPanel(app), (node) => node.type === 'h3').map((node) => app.textOf(node))
  assert.deepEqual(headings, ['今天1 条', '昨天1 条', '时间未记录2 条'])
  assert.match(app.textOf(activityRow(app, 'today')), /00:05/)
  assert.match(app.textOf(activityRow(app, 'yesterday')), /23:55/)
  for (const id of ['bad-time', 'missing-time']) {
    const time = activityTreeNodes(activityRow(app, id), (node) => node.type === 'time')[0]
    assert.equal(app.textOf(time), '未记录'); assert.equal(time.props.dateTime, undefined)
  }
  assert.match(app.textOf(activityRow(app, 'bad-time')), /未记录账号/)
})

test('successful check-in summaries only count confirmed new rewards and keep already-signed and unavailable outcomes distinct', async () => {
  const app = modelPageHarness({ ...workState(), activities: [
    activityFixture({ id: 'part-known', action: 'checkin.auto', category: 'checkin', items: [{ accountLabel: '甲', outcome: 'success', reward: 20 }, { accountLabel: '乙', outcome: 'success' }, { accountLabel: '丙', outcome: 'already', reward: 999 }] }),
    activityFixture({ id: 'already', action: 'checkin.manual', category: 'checkin', outcome: 'info', reward: 999, items: [{ accountLabel: '已签账号', outcome: 'already', reward: 999 }] }),
    activityFixture({ id: 'unavailable', action: 'checkin.auto', category: 'checkin', outcome: 'info', items: [{ accountLabel: '无活动账号', outcome: 'unavailable' }] }),
    activityFixture({ id: 'quota-success', action: 'quota.refresh', category: 'quota', items: [{ accountLabel: '额度账号', outcome: 'success', reward: 777 }] }),
  ] })
  onTestFinished(() => app.unmount()); await app.flush(); await app.clickTab('活动记录')
  assert.match(app.textOf(activityRow(app, 'part-known')), /3 个账号.*已确认 \+20 积分.*1 个当日已签/)
  assert.doesNotMatch(app.textOf(activityRow(app, 'part-known')), /999|\+0/)
  assert.match(app.textOf(activityRow(app, 'already')), /当日已签.*已签账号/)
  assert.doesNotMatch(app.textOf(activityRow(app, 'already')), /999|\+0/)
  assert.match(app.textOf(activityRow(app, 'unavailable')), /无可领取活动.*无活动账号/)
  assert.doesNotMatch(app.textOf(activityRow(app, 'quota-success')), /777|积分|签到/)
})

test('copying an activity whitelists safe fields and offers a plain text fallback without synthetic demo markers', async () => {
  const state = { ...workState(), activities: [activityFixture({ id: 'copy-error', category: 'quota', action: 'quota.refresh', status: 'error', detail: '公开错误说明', accountLabel: '历史账号', cookie: 'private-cookie', session: { cookie: 'private-nested-cookie' }, query: { device_id: 'private-device-id' }, items: [{ accountLabel: '历史账号', outcome: 'error', detail: '公开子项', session: { cookie: 'private-item-cookie' } }] })] }
  const app = modelPageHarness(state)
  onTestFinished(() => app.unmount()); await app.flush(); await app.clickTab('活动记录')
  const copy = app.find((node) => node.props?.['aria-label'] === '复制活动详情：刷新工作额度')
  assert.ok(copy)
  await copy.props.onClick(); await app.flush()
  const fallback = app.find((node) => node.type === 'textarea' && node.props?.['aria-label'] === '可手动复制的活动详情')
  assert.ok(fallback); assert.equal(fallback.props.readOnly, true)
  const content = JSON.parse(fallback.props.value)
  assert.equal(content.id, 'copy-error'); assert.equal(content.accountLabel, '历史账号'); assert.equal(content.items[0].detail, '公开子项')
  assert.doesNotMatch(fallback.props.value, /private-|cookie|session|device_id|"demo"|演示/)
})

test('activity error-only empty state can switch back, and clearing with confirmation refreshes to an unfiltered empty history', async () => {
  const state = { ...workState(), activities: [activityFixture()] }
  const app = modelPageHarness(state, (path) => {
    assert.equal(path, '/activities/clear'); state.activities = []; return { ok: true }
  })
  onTestFinished(() => app.unmount()); await app.flush(); await app.clickTab('活动记录')
  activityOnlyErrorsSwitch(app).props.onClick(); await app.flush()
  assert.ok(app.find((node) => node.type?.name === 'Empty' && node.props.title === '暂无异常记录'))
  activityOnlyErrorsSwitch(app).props.onClick(); await app.flush()
  assert.equal(activityRows(app).length, 1)
  await app.button('清空记录').props.onClick(); await app.flush()
  assert.equal(app.confirmations.length, 1)
  assert.equal(activityRows(app).length, 0)
  assert.ok(app.find((node) => node.type?.name === 'Empty' && node.props.title === '这里会记录你的操作'))
  assert.equal(app.button('清空记录').props.disabled, true)
  assert.equal(app.requests.filter((call) => call.path === '/activities/clear').length, 1)
})

test('an older background state response cannot overwrite a newer explicit activity refresh', async () => {
  const state = { ...workState(), models: [{ ...model }] }
  let holdBackground = false, finishBackground
  const app = pageHarness(async (path) => {
    assert.equal(path, '/state')
    const snapshot = structuredClone(state)
    if (holdBackground) {
      holdBackground = false
      return new Promise((resolve) => { finishBackground = () => resolve(snapshot) })
    }
    return snapshot
  })
  onTestFinished(() => app.unmount()); await app.flush()
  holdBackground = true
  const background = [...app.timers.values()].find((timer) => timer.ms === 60_000).fn()
  await app.flush()
  state.models = [{ ...model, name: '最新目录' }]
  state.activities = [activityFixture({ id: 'latest', title: '最新活动' })]
  await app.clickTab('活动记录'); await app.button('刷新').props.onClick(); await app.flush()
  assert.match(app.text, /最新活动/)
  finishBackground(); await background; await app.flush()
  assert.match(app.text, /最新活动/)
  await app.clickTab('模型')
  assert.ok(app.find((node) => node.props?.['aria-label'] === '启用 最新目录'))
  assert.equal(app.button('保存模型配置').props.disabled, true)
})

test.each(['success', 'read failure', 'write failure'])('clearing filtered activities changes the list and filter only once the write is confirmed (%s)', async outcome => {
  const state = { ...workState(), activities: [activityFixture({ status: 'error' })] }
  let cleared = false
  const app = pageHarness(async path => {
    if (path === '/activities/clear') {
      if (outcome === 'write failure') throw new Error('write failed')
      cleared = true; state.activities = []
      return { ok: true }
    }
    assert.equal(path, '/state')
    if (cleared && outcome === 'read failure') throw new Error('refresh failed')
    return structuredClone(state)
  })
  onTestFinished(() => app.unmount()); await app.flush(); await app.clickTab('活动记录')
  activityOnlyErrorsSwitch(app).props.onClick(); await app.flush()
  await app.button('清空记录').props.onClick(); await app.flush()
  assert.equal(activityOnlyErrorsSwitch(app).props['aria-checked'], !cleared)
  assert.equal(activityRows(app).length, cleared ? 0 : 1)
  assert.equal(app.button('清空记录').props.disabled, cleared)
  assert.equal(app.requests.filter(call => call.path === '/activities/clear').length, 1)
})

test('a late failed reconnect cannot hide a newer successful settings load', async () => {
  let reads = 0, rejectOldReconnect
  const app = pageHarness(async (path) => {
    assert.equal(path, '/state')
    if (++reads === 1) throw new Error('initial connection failed')
    if (reads === 2) return new Promise((resolve, reject) => { rejectOldReconnect = reject })
    return workState()
  })
  onTestFinished(() => app.unmount()); await app.flush()
  const reconnect = app.find((node) => node.type?.name === 'Empty').props.action
  const oldReconnect = reconnect.props.onClick(); await app.flush()
  await reconnect.props.onClick(); await app.flush()
  assert.ok(app.button('添加账号'))
  rejectOldReconnect(new Error('old reconnect failed')); await oldReconnect; await app.flush()
  assert.ok(app.button('添加账号'))
  assert.equal(app.find((node) => node.type?.name === 'Empty' && node.props.title === '暂时无法读取插件状态'), undefined)
})

test('a failed focus refresh that supersedes the initial load leaves a retry instead of a permanent skeleton', async () => {
  let reads = 0, finishOld
  const app = pageHarness(async path => {
    assert.equal(path, '/state')
    if (++reads === 1) return new Promise(resolve => { finishOld = resolve })
    if (reads === 2) throw new Error('focus refresh failed')
    return workState()
  })
  onTestFinished(() => app.unmount()); await app.flush()
  await [...app.timers.values()].find(timer => timer.ms === 60_000).fn(); await app.flush()
  finishOld({ ...workState(), version: 'old' }); await app.flush()
  const reconnect = app.find(node => node.type?.name === 'Empty' && node.props.title === '暂时无法读取插件状态')
  assert.ok(reconnect)
  await reconnect.props.action.props.onClick(); await app.flush()
  assert.ok(app.button('添加账号'))
})

test.each([{ accounts: [] }, { models: [null], accounts: [] }, { accounts: [null], models: [] }])('an incomplete state response preserves the displayed account and model draft (%j)', async incomplete => {
  let snapshot = { ...manualCheckinState(), checkinEnabled: false }
  const app = pageHarness(async path => {
    if (path === '/accounts/check') return { ok: true, checks: [] }
    if (path === '/quota') return { accountId: 'a', quota: { available: 20, windows: [] } }
    assert.equal(path, '/state')
    return structuredClone(snapshot)
  })
  onTestFinished(() => app.unmount()); await app.flush(); await app.clickTab('模型')
  app.find(node => node.props?.['aria-label'] === '启用 Example').props.onChange({ target: { checked: false } })
  await app.flush(); await app.clickTab('活动记录')
  snapshot = incomplete
  await app.button('刷新').props.onClick(); await app.flush()
  assert.ok(app.find(node => node.props?.role === 'alert'))
  await app.clickTab('模型')
  assert.equal(app.find(node => node.props?.['aria-label'] === '启用 Example').props.checked, false)
  assert.equal(app.button('保存模型配置').props.disabled, false)
  await app.clickTab('账号')
  assert.match(quotaText(app), /积分20/)
})

test.each(['success', 'failure'])('a slow initial quota %s cannot replace a newer state snapshot for the same account', async (outcome) => {
  const state = { ...workState(), accounts: [{ id: 'a', label: '当前账号', health: { state: 'available', checkedAt: new Date().toISOString() }, quota: { available: 20, windows: [] } }], activeAccountId: 'a' }
  let finishQuota
  const app = pageHarness(async (path) => {
    if (path === '/state') return structuredClone(state)
    assert.equal(path, '/quota')
    return new Promise((resolve, reject) => { finishQuota = () => outcome === 'success' ? resolve({ accountId: 'a', quota: { available: 1, windows: [] } }) : reject(new Error('stale quota error')) })
  })
  onTestFinished(() => app.unmount()); await app.flush()
  state.accounts[0].quota.available = 99
  await [...app.timers.values()].find((timer) => timer.ms === 60_000).fn(); await app.flush()
  assert.match(quotaText(app), /99/)
  finishQuota(); await app.flush()
  assert.match(quotaText(app), /99/)
  assert.equal(app.find((node) => node.props?.className === 'dbd-quota-error'), undefined)
})

test('a confirmed rename closes its form when the following state refresh fails and clearly reports the saved outcome', async () => {
  const state = { ...workState(), accounts: [{ id: 'a', label: '旧名称', health: { state: 'available', checkedAt: new Date().toISOString() } }] }
  let saved = false, formError
  const app = pageHarness(async (path) => {
    if (path === '/accounts/save') { saved = true; state.accounts[0].label = '新名称'; return { ok: true } }
    assert.equal(path, '/state')
    if (saved) throw new Error('follow-up read failed')
    return structuredClone(state)
  })
  onTestFinished(() => app.unmount()); await app.flush()
  app.find((node) => node.props?.['aria-label'] === '修改名称 旧名称').props.onClick(); await app.flush()
  await app.find((node) => node.type?.name === 'AccountForm').props.onSave({ id: 'a', label: '新名称' }, (error) => { formError = error }); await app.flush()
  assert.equal(formError, undefined)
  assert.equal(app.find((node) => node.type?.name === 'AccountForm'), undefined)
  assert.ok(app.find(node => node.props?.['aria-label'] === '修改名称 新名称'))
  assert.match(app.text, /操作已完成.*页面状态刷新失败/)
  assert.equal(app.requests.filter((call) => call.path === '/accounts/save').length, 1)
})

test('a confirmed account switch updates composer credits even when the settings follow-up refresh fails', async () => {
  const state = manualCheckinState()
  state.checkinEnabled = false
  for (const account of state.accounts) account.health = { state: 'available', checkedAt: new Date().toISOString() }
  let switched = false
  const app = pageHarness(async (path, options) => {
    if (path === '/accounts/activate') { switched = true; state.activeAccountId = 'b'; return { ok: true } }
    if (path === '/state') {
      if (switched && !options.signal) throw new Error('settings refresh failed')
      return structuredClone(state)
    }
    assert.equal(path, '/quota')
    return { accountId: state.activeAccountId, quota: structuredClone(state.accounts.find((account) => account.id === state.activeAccountId).quota) }
  }, null, (ui) => ({ type: 'test-root', props: { children: [ui.SettingsPage(), ui.ComposerAccountChip({ useProjection: () => ({ next: { provider: 'doubao' } }) })] } }))
  onTestFinished(() => app.unmount()); await app.flush()
  const chip = () => app.find((node) => node.props?.className === 'dbd-chip-trigger')
  assert.match(app.textOf(chip()), /积分 20/)
  await accountSwitchButton(app, '备用账号').props.onClick(); await app.flush()
  assert.match(app.textOf(chip()), /积分 40/)
  assert.equal(accountSwitchButton(app, '备用账号').props.disabled, true)
  assert.match(quotaText(app), /积分40/)
  assert.match(app.text, /操作已完成.*页面状态刷新失败/)
  assert.equal(app.requests.filter((call) => call.path === '/accounts/activate').length, 1)
})

test('a confirmed removal drops the removed account and its pool membership when the following state refresh fails', async () => {
  const state = { ...manualCheckinState(), autoSwitch: true, accountPoolIds: ['a'], checkinEnabled: false }
  for (const account of state.accounts) account.health = { state: 'available', checkedAt: new Date().toISOString() }
  let removed = false
  const app = pageHarness(async path => {
    if (path === '/accounts/remove') { removed = true; return { ok: true } }
    if (path === '/quota') return { accountId: removed ? 'b' : 'a', quota: { available: removed ? 40 : 20, windows: [] } }
    assert.equal(path, '/state')
    if (removed) throw new Error('refresh failed')
    return structuredClone(state)
  })
  onTestFinished(() => app.unmount()); await app.flush()
  app.find(node => node.props?.['aria-label'] === '移除账号 主账号').props.onClick(); await app.flush()
  assert.doesNotMatch(app.text, /主账号/)
  assert.equal(accountAutoSwitch(app).props['aria-checked'], false)
  assert.match(quotaText(app), /积分40/)
  assert.match(app.text, /操作已完成.*页面状态刷新失败/)
  assert.equal(app.requests.filter(call => call.path === '/accounts/remove').length, 1)
})

test.each([undefined, { windows: [null] }, { windows: 'unexpected' }])('a malformed quota preserves the prior balance and allows refresh (%j)', async quota => {
  const state = loggedInModels([])
  state.accounts[0].health = { state: 'available', checkedAt: new Date().toISOString() }
  state.accounts[0].quota = { available: 123, windows: [] }
  const app = pageHarness(async path => {
    if (path === '/state') return structuredClone(state)
    assert.equal(path, '/quota')
    return { accountId: 'a', quota }
  })
  onTestFinished(() => app.unmount()); await app.flush()
  assert.match(quotaText(app), /积分123.*积分刷新失败/)
  assert.equal(app.button('刷新额度').props.disabled, false)
})

test.each(['quota first', 'state first'])('state and quota requests keep the newer quota when completion order is %s', async (completionOrder) => {
  const state = { ...workState(), accounts: [{ id: 'a', label: '当前账号', health: { state: 'available', checkedAt: new Date().toISOString() }, quota: { available: 20, windows: [], updatedAt: '2030-02-01T00:00:00.000Z' } }], activeAccountId: 'a' }
  let background, finishOldState, finishQuota, started = false
  const app = pageHarness(async (path) => {
    if (path === '/state') {
      const snapshot = structuredClone(state)
      if (started) return new Promise((resolve) => { finishOldState = () => resolve(snapshot) })
      return snapshot
    }
    assert.equal(path, '/quota')
    return new Promise((resolve) => { finishQuota = () => {
      state.accounts[0].quota = { available: 99, windows: [], updatedAt: '2030-02-01T00:00:01.000Z' }
      resolve({ accountId: 'a', quota: structuredClone(state.accounts[0].quota) })
    } })
  }, null, null, {
    // Focus events can arrive after React commits the account but before its passive quota effect runs.
    beforeEffects({ timers, requests, tree }) {
      if (!started && requests.length === 1 && activityTreeNodes(tree, (node) => node.props?.className === 'dbd-account').length) {
        started = true
        background = [...timers.values()].find((timer) => timer.ms === 60_000).fn()
      }
    },
  })
  onTestFinished(() => app.unmount()); await app.flush()
  assert.deepEqual(app.requests.map((call) => call.path), ['/state', '/state', '/quota'])
  if (completionOrder === 'quota first') {
    finishQuota(); await app.flush()
    assert.match(quotaText(app), /99/)
    finishOldState(); await background; await app.flush()
  } else {
    finishOldState(); await background; await app.flush()
    assert.match(quotaText(app), /20/)
    finishQuota(); await app.flush()
  }
  assert.match(quotaText(app), /99/)
  assert.equal(app.find((node) => node.props?.className === 'dbd-quota-error'), undefined)
})

test('when the latest state request fails, the last displayed snapshot is preserved and older pending reads stay discarded', async () => {
  const state = { ...workState(), activities: [activityFixture({ id: 'visible', title: '已展示活动' })] }
  let holdOldRead = false, failLatest = false, finishOldRead
  const app = pageHarness(async (path) => {
    assert.equal(path, '/state')
    if (failLatest) throw new Error('latest state read failed')
    const snapshot = structuredClone(state)
    if (holdOldRead) { holdOldRead = false; return new Promise((resolve) => { finishOldRead = () => resolve(snapshot) }) }
    return snapshot
  })
  onTestFinished(() => app.unmount()); await app.flush(); await app.clickTab('活动记录')
  state.activities = [activityFixture({ id: 'obsolete', title: '较早请求活动' })]
  holdOldRead = true
  const oldRead = [...app.timers.values()].find((timer) => timer.ms === 60_000).fn(); await app.flush()
  failLatest = true
  await app.button('刷新').props.onClick(); await app.flush()
  assert.match(app.text, /已展示活动/)
  assert.ok(app.find((node) => node.props?.role === 'alert'))
  finishOldRead(); await oldRead; await app.flush()
  assert.match(app.text, /已展示活动/)
  assert.doesNotMatch(app.text, /较早请求活动/)
})

test.each(['selection', 'session'])('model-test batches bind the session version and stop remaining requests after an account %s change', async (change) => {
  const state = loggedInModels([{ ...model, id: 'first', name: '第一项' }, { ...model, id: 'second', name: '第二项' }, { ...model, id: 'third', name: '第三项' }])
  state.accounts.push({ id: 'b', label: '备用账号' })
  state.accountVersions = { a: 'original-session-version', b: 'other-session-version' }
  let finishFirst
  const calls = []
  const app = modelPageHarness(state, async (path, options) => {
    assert.equal(path, '/models/test')
    calls.push(JSON.parse(options.body))
    await new Promise(resolve => { finishFirst = resolve })
    return Response.json({ ok: false, error: '账号或登录会话已变化。', code: 'ACCOUNT_CHANGED' }, { status: 409 })
  })
  onTestFinished(() => app.unmount()); await app.flush(); await app.clickTab('模型')
  const running = modelBatchButton(app).props.onClick(); await app.flush()
  if (change === 'selection') state.activeAccountId = 'b'
  else state.accountVersions.a = 'replacement-session-version'
  await [...app.timers.values()].find(timer => timer.ms === 60_000).fn(); await app.flush()
  finishFirst(); await running; await app.flush()
  assert.deepEqual(calls, [{ id: 'first', accountId: 'a', accountSessionVersion: 'original-session-version' }])
  assert.match(app.text, /测试已停止.*剩余模型未发送/)
  assert.doesNotMatch(app.text, /3 个通过/)
  assert.equal(app.find(node => node.props?.['aria-label'] === '测试结果 — 第二项'), undefined)
})

test('a mismatched model-test response stops the batch before another model request', async () => {
  const state = loggedInModels([{ ...model, id: 'first', name: '第一项' }, { ...model, id: 'second', name: '第二项' }])
  state.accountVersions = { a: 'original-session-version' }
  const app = modelPageHarness(state, path => {
    assert.equal(path, '/models/test')
    return { ok: true, latencyMs: 1, accountId: 'a', accountSessionVersion: 'other-session-version' }
  })
  onTestFinished(() => app.unmount()); await app.flush(); await app.clickTab('模型')
  await modelBatchButton(app).props.onClick(); await app.flush()
  assert.equal(modelTestRequests(app).length, 1)
  assert.match(app.text, /测试已停止/)
})

test('a model-test batch pins revision zero, stops after a conflict and adopts the new revision for a manual retry', async () => {
  const state = loggedInModels([{ ...model, id: 'first', name: '第一项' }, { ...model, id: 'second', name: '第二项' }, { ...model, id: 'third', name: '第三项' }])
  state.modelRevision = 0
  state.accountVersions = { a: 'session-v1' }
  const calls = []
  const app = modelPageHarness(state, (path, options) => {
    if (path === '/accounts/check') return { ok: true, checks: [] }
    assert.equal(path, '/models/test')
    calls.push(JSON.parse(options.body))
    if (calls.length === 2) {
      state.modelRevision = 1; state.models[1].name = '更新后的第二项'
      return Response.json({ ok: false, error: '配置已更新', code: 'MODEL_CONFIG_CONFLICT' }, { status: 409 })
    }
    return { ok: true, latencyMs: 2 }
  })
  onTestFinished(() => app.unmount()); await app.flush(); await app.clickTab('模型')
  await modelBatchButton(app).props.onClick(); await app.flush()
  const binding = { accountId: 'a', accountSessionVersion: 'session-v1' }
  assert.deepEqual(calls, [{ id: 'first', ...binding, expectedRevision: 0 }, { id: 'second', ...binding, expectedRevision: 0 }])
  assert.match(app.text, /测试已停止.*模型配置.*剩余模型未发送/)
  assert.doesNotMatch(app.text, /等待测试|正在测试|启用模型测试完成/)
  assert.match(modelTestResult(app, '第一项'), /测试通过/)
  await modelTestButton(app, '更新后的第二项').props.onClick(); await app.flush()
  assert.deepEqual(calls[2], { id: 'second', ...binding, expectedRevision: 1 })
  assert.match(modelTestResult(app, '更新后的第二项'), /测试通过/)
})

test('an individual model-test revision conflict preserves a draft for another model and clears pending badges', async () => {
  const state = loggedInModels([{ ...model, id: 'first', name: '第一项' }, { ...model, id: 'second', name: '第二项' }])
  state.modelRevision = 7
  const app = modelPageHarness(state, path => {
    if (path === '/accounts/check') return { ok: true, checks: [] }
    assert.equal(path, '/models/test')
    state.modelRevision = 8; state.models[0].maxTokens = 4096
    return Response.json({ ok: false, error: '配置已更新', code: 'MODEL_CONFIG_CONFLICT' }, { status: 409 })
  })
  onTestFinished(() => app.unmount()); await app.flush(); await app.clickTab('模型')
  const enabled = () => app.find(node => node.props?.['aria-label'] === '启用 第一项')
  enabled().props.onChange({ target: { checked: false } }); await app.flush()
  await modelTestButton(app, '第二项').props.onClick(); await app.flush()
  assert.deepEqual(modelTestRequests(app).map(call => JSON.parse(call.options.body)), [{ id: 'second', expectedRevision: 7 }])
  assert.equal(enabled().props.checked, false)
  assert.equal(modelSaveStatus(app).props['data-dirty'], true)
  assert.equal(app.find(node => node.props?.['aria-label'] === '测试结果 — 第二项'), undefined)
  assert.match(app.text, /测试已停止.*模型配置/)
  assert.doesNotMatch(app.text, /剩余模型未发送/)
})


test('a legacy state snapshot omits both optional model-test binding fields', async () => {
  const app = modelPageHarness(loggedInModels([model]), path => {
    assert.equal(path, '/models/test')
    return { ok: true, latencyMs: 1, accountId: 'a', accountSessionVersion: 'current-server-version' }
  })
  onTestFinished(() => app.unmount()); await app.flush(); await app.clickTab('模型')
  await modelTestButton(app, model.name).props.onClick(); await app.flush()
  assert.deepEqual(JSON.parse(modelTestRequests(app)[0].options.body), { id: model.id })
  assert.match(modelTestResult(app, model.name), /测试通过/)
})

test('explicit plugin theme reaches settings, chip and portal roots, and replaces host palette aliases', async () => {
  const css = load().exported.__test.CSS
  assert.match(css, /:root:root \.dbd\[data-dbd-theme="light"\],:root:root \.dbd-chip\[data-dbd-theme="light"\],:root:root \.dbd-credit-pop\[data-dbd-theme="light"\]\{[^}]*color-scheme:light/)
  assert.match(css, /:root:root \.dbd\[data-dbd-theme="dark"\],:root:root \.dbd-chip\[data-dbd-theme="dark"\],:root:root \.dbd-credit-pop\[data-dbd-theme="dark"\]\{[^}]*color-scheme:dark/)
  assert.match(css, /:root:root \.dbd\[data-dbd-theme="light"\],:root:root \.dbd\[data-dbd-theme="dark"\],[\s\n]*:root:root \.dbd-chip\[data-dbd-theme="light"\],:root:root \.dbd-chip\[data-dbd-theme="dark"\]\{[^}]*background-color:var\(--dbd-bg\)/)
  const explicitLight = css.match(/:root:root \.dbd\[data-dbd-theme="light"\][^{]*\{([^}]*)\}/)?.[1] || ''
  assert.doesNotMatch(explicitLight, /--dsw-alias-/, 'explicit light must not read host aliases')
  assert.match(source, /data-dbd-theme': themeMode\(snapshot\)/)
  const app = modelPageHarness({ ...workState(), theme: 'dark' })
  onTestFinished(() => app.unmount()); await app.flush()
  const main = app.find((node) => node.type === 'main' && node.props?.className === 'dbd')
  assert.ok(main)
  assert.equal(main.props['data-dbd-theme'], 'dark')
})

test('profiles isolate drafts, restore the original one and bind its save to the selected account', async () => {
  const state = { ...manualCheckinState(), modelProfilesSupported: true, modelRevision: 1 }
  const saves = []
  const app = modelPageHarness(state, (path, options) => {
    if (path === '/accounts/check') return { ok: true, checks: [] }
    assert.equal(path, '/models/save')
    const body = JSON.parse(options.body)
    saves.push(body)
    state.models = body.models
    return { ok: true, modelRevision: ++state.modelRevision }
  })
  onTestFinished(() => app.unmount()); await app.flush(); await app.clickTab('模型')
  const enabled = () => app.find(node => node.props?.['aria-label'] === '启用 Example')
  const poll = [...app.timers.values()].find(timer => timer.ms === 60_000).fn
  enabled().props.onChange({ target: { checked: false } }); await app.flush()
  state.activeAccountId = 'b'; state.modelRevision++
  await poll(); await app.flush()
  assert.match(app.text, /按账号保存 · 备用账号/)
  assert.equal(enabled().props.checked, true)
  assert.equal(app.button('保存模型配置').props.disabled, true)
  state.activeAccountId = 'a'; state.modelRevision++
  await poll(); await app.flush()
  assert.match(app.text, /按账号保存 · 主账号/)
  assert.equal(enabled().props.checked, false)
  await app.button('保存模型配置').props.onClick(); await app.flush()
  assert.equal(saves.length, 1)
  assert.equal(saves[0].expectedAccountId, 'a')
  assert.equal(saves[0].expectedRevision, 3)
})

test('profile conflicts caused by changing the selected account never offer merging into the other account', async () => {
  const state = { ...manualCheckinState(), modelProfilesSupported: true, modelRevision: 7 }
  const app = modelPageHarness(state, path => {
    if (path === '/accounts/check') return { ok: true, checks: [] }
    assert.equal(path, '/models/save')
    state.activeAccountId = 'b'; state.modelRevision++
    return Response.json({ ok: false, error: '当前账号已切换', code: 'MODEL_CONFIG_CONFLICT' }, { status: 409 })
  })
  onTestFinished(() => app.unmount()); await app.flush(); await app.clickTab('模型')
  app.find(node => node.props?.['aria-label'] === '启用 Example').props.onChange({ target: { checked: false } }); await app.flush()
  await app.button('保存模型配置').props.onClick(); await app.flush()
  assert.match(app.text, /按账号保存 · 备用账号/)
  assert.equal(app.button('把本地改动合并到最新配置'), undefined)
  assert.equal(app.button('保存模型配置').props.disabled, true)
})

test('model tests use explicit probes, reject invalid generated images and exclude image generation from batches', async () => {
  const state = loggedInModels([{ ...model, images: true, reasoning: true }, { ...model, id: 'image-gen', name: '生图' }])
  const calls = []
  let images = ['http://cdn.byteimg.com/x', 'https://cdn.byteimg.com:8443/x', 'https://cdn.byteimg.com/', 'https://cdn.byteimg.com/' + 'x'.repeat(8192), 'https://cdn.example.invalid/x', 'https://user@cdn.byteimg.com/x']
  const app = modelPageHarness(state, (path, options) => {
    if (path === '/accounts/check') return { ok: true, checks: [] }
    assert.equal(path, '/models/test')
    const body = JSON.parse(options.body)
    calls.push(body)
    return { ok: true, capability: body.capability || 'text', reasoningVisible: false, images: images.map(url => ({ url })) }
  })
  onTestFinished(() => app.unmount()); await app.flush(); await app.clickTab('模型')
  assert.equal(app.textOf(modelBatchButton(app)), '测试 1 个文本模型')
  app.find(node => node.props?.['aria-label'] === '预设与专项测试').props.onClick(); await app.flush()
  for (const label of ['测试 1 个文本模型', '测试图片输入', '测试思考', '试生成图片']) {
    app.button(label).props.onClick(); await app.flush()
    assert.equal(app.find(node => node.type === 'img'), undefined)
  }
  assert.match(modelTestResult(app, '生图'), /未返回有效/)
  assert.match(modelTestResult(app, model.name), /未返回可见思考/)
  images = ['https://cdn.byteimg.com/preview.png?token=demo']
  app.button('重测').props.onClick(); await app.flush()
  assert.match(modelTestResult(app, '生图'), /生图通过/)
  const img = app.find(node => node.type === 'img')
  assert.equal(img.props.referrerPolicy, 'no-referrer')
  assert.equal(img.props.src, images[0])
  assert.deepEqual(calls, [{ id: model.id }, { id: model.id, capability: 'image-input' }, { id: model.id, capability: 'reasoning' }, { id: 'image-gen', capability: 'image-generation' }, { id: 'image-gen', capability: 'image-generation' }])
})

test('stopping a text batch waits for the current request and never sends the next one', async () => {
  const state = loggedInModels([model, { ...model, id: 'other', name: '后续模型' }])
  let release
  const app = modelPageHarness(state, path => {
    if (path === '/accounts/check') return { ok: true, checks: [] }
    assert.equal(path, '/models/test')
    return new Promise(resolve => { release = resolve })
  })
  onTestFinished(() => app.unmount()); await app.flush(); await app.clickTab('模型')
  modelBatchButton(app).props.onClick(); await app.flush()
  modelBatchButton(app).props.onClick(); await app.flush()
  assert.equal(modelBatchButton(app).props.disabled, true)
  release({ ok: true, latencyMs: 10 }); await app.flush()
  assert.equal(modelTestRequests(app).length, 1)
  assert.match(modelTestResult(app, model.name), /测试通过/)
  assert.match(modelTestResult(app, '后续模型'), /未测试/)
})

test.each([['already', '今日已签'], ['unavailable', '暂无活动']])('a newer read-only %s observation replaces stale check-in errors in both row and summary', async (status, label) => {
  const state = { ...manualCheckinState(), checkinPlans: { a: { state: 'done' } } }
  const date = checkinDay()
  state.accounts[0].checkin = { date, status: 'error', message: '提交结果待核对。', checkedAt: new Date(Date.now() - 1000).toISOString() }
  state.accounts[0].checkinCheck = { date, status, checkedAt: new Date().toISOString() }
  const app = modelPageHarness(state)
  onTestFinished(() => app.unmount()); await app.flush()
  assert.match(app.textOf(app.find(node => node.props?.className === 'dbd-checkin-summary')), new RegExp(label + ' 1 个'))
  assert.equal(app.textOf(app.find(node => node.props?.className === 'dbd-checkin-pill')), label)
  assert.doesNotMatch(app.text, /提交结果待核对|重试签到/)
})

test('first-use guide checks the connection after an explicitly confirmed desktop sync and waits for the user to test text', async () => {
  const state = { ...loggedInModels([model]), desktopAccountSwitchSupported: true, accountSwitchSupported: false }
  state.accounts[0].health = { state: 'error', checkedAt: new Date().toISOString() }
  const calls = []
  const app = modelPageHarness(state, (path, options) => {
    calls.push({ path, body: JSON.parse(options.body) })
    if (path === '/accounts/activate') return { ok: true, desktopSynced: true }
    if (path === '/accounts/check') state.accounts[0].health.state = 'available'
    return { ok: true }
  })
  onTestFinished(() => app.unmount()); await app.flush()
  await app.button('同步豆包并检查').props.onClick(); await app.flush()
  assert.deepEqual(calls, [{ path: '/accounts/activate', body: { id: 'a', syncDesktop: true } }, { path: '/accounts/check', body: { id: 'a' } }])
  assert.match(app.text, /可能消耗工作额度/)
  app.button('验证首个文本模型').props.onClick(); await app.flush()
  assert.deepEqual(calls[2], { path: '/models/test', body: { id: model.id } })
  assert.equal(app.find(node => node.props?.['aria-label'] === '首次使用引导'), undefined)
})

test('a filtered text test and batch edit affect only matching rows, and advanced edits keep the original model key', async () => {
  const state = loggedInModels([{ ...model, id:'a', badge:'0.5x' }, { ...model, id:'b', name:'Other', modelItemKey:'other', images:true, badge:'0.1x' }])
  const requests = []
  const app = modelPageHarness(state, (path, options) => {
    const data = JSON.parse(options.body)
    requests.push({path, data})
    if (path === '/models/test') return { ok:true, latencyMs:33 }
    if (path === '/models/save') { state.models = data.models; return {ok:true, modelRevision:1} }
    throw new Error(path)
  })
  onTestFinished(() => app.unmount())
  await app.flush(); await app.clickTab('模型')
  const control = label => app.find(node => node.props?.['aria-label'] === label)
  const change = async (label,value) => { control(label).props.onChange({ target:{ value, checked:value } }); await app.flush() }
  await change('按积分倍率筛选', '0.1')
  await app.button('测试匹配项（1）').props.onClick(); await app.flush()
  assert.deepEqual(requests.filter(r => r.path === '/models/test').map(r => r.data.id), ['b'])
  await change('按积分倍率筛选', 'all')
  await change('按能力筛选', 'images')
  app.button('停用匹配项').props.onClick(); await app.flush()
  assert.equal(control('启用 Other').props.checked, false)
  app.button('启用匹配项').props.onClick(); await app.flush()
  await change('按能力筛选','all')
  control('高级设置 — Other').props.onClick(); await app.flush()
  await change('显示名称 — Other','轻量')
  await change('工具调用 — Other',false)
  await change('默认输出 — Other','2048')
  app.button('置顶').props.onClick(); await app.flush()
  await app.button('保存模型配置').props.onClick(); await app.flush()
  assert.deepEqual(state.models.map(item=>item.id), ['b','a'])
  assert.equal(state.models[0].pinned, true)
  assert.equal(state.models[0].displayName, '轻量')
  assert.equal(state.models[0].name, 'Other')
  assert.equal(state.models[0].maxTokens, 2048)
  assert.equal(state.models[0].tools, false)
  assert.equal(state.models[1].enabled, true)
})

test('editing the credit warning is explicit and leaves check-in untouched', async () => {
  const state = { ...manualCheckinState(), creditWarning:null }
  const app = pageHarness(async (path, options) => {
    if (path === '/quota') return {ok:true, accountId:'a', quota:state.accounts[0].quota}
    if (path === '/quota/warning') state.creditWarning=JSON.parse(options.body).limit
    return structuredClone(state)
  })
  onTestFinished(() => app.unmount())
  await app.flush()
  const change = async (label,value) => { app.find(node => node.props?.['aria-label'] === label).props.onChange({target:{value,checked:value}}); await app.flush() }
  await change('积分警戒线','20')
  await app.button('保存预警').props.onClick(); await app.flush()
  assert.equal(state.creditWarning,20)
  assert.match(quotaText(app,'a'), /余额低/)
  assert.doesNotMatch(quotaText(app,'b'), /余额低/)
  await change('积分警戒线','')
  await app.button('保存预警').props.onClick(); await app.flush()
  assert.equal(state.creditWarning,null)
  assert.equal(app.requests.some(row => row.path.startsWith('/checkin')),false)
})

test('composer only acknowledges official handling for the visible session, and drops stale cards on navigation', async () => {
  let sessionId='first'
  const answers=[]
  const app = pageHarness(async (path, options) => {
    const data=JSON.parse(options.body)
    if(path==='/confirmations/list')return{cards:data.sessionId==='first'?[{id:'one',label:'确认操作',title:'核对目标文件',expiresAt:new Date(Date.now()+50000).toISOString()}]:[]}
    assert.equal(path,'/confirmations/answer')
    answers.push(data)
    return {ok:true}
  },null,ui=>ui.ConfirmationDock({sessionId,useProjection:()=>({next:{provider:'doubao'}})}))
  onTestFinished(()=>app.unmount())
  await app.flush()
  assert.match(app.text,/核对目标文件/)
  assert.equal(app.button('允许本次'),undefined)
  const answer=app.button('已在豆包处理，继续').props.onClick
  await Promise.all([answer(),answer()]);await app.flush()
  assert.deepEqual(answers,[{sessionId:'first',id:'one',action:'handled'}])
  sessionId='second';app.rerender();await app.flush()
  assert.equal(app.text,'')
})

test('zero balances and unavailable reset times stay distinct', () => {
  const { lowCredit,resetLabel }=load().exported.__test
  assert.equal(lowCredit(0,0), true)
  assert.equal(lowCredit(undefined,20), false)
  assert.equal(lowCredit(10,null), false)
  assert.equal(resetLabel('invalid'), '')
  assert.match(resetLabel('2026-12-01T12:00:00Z', Date.parse('2026-12-01T09:30:00Z')), /2 小时 30 分钟后重置/)
})

test.each([true, false])('removing an account with artwork needs a separate deletion confirmation (%s)', async confirmDeletion => {
  const state = { ...manualCheckinState(), checkinEnabled: false }
  const removals = []
  const app = pageHarness(async (path, options) => {
    if (path === '/state') return structuredClone(state)
    if (path === '/quota') return { accountId: 'a', quota: { available: 20, windows: [] } }
    assert.equal(path, '/accounts/remove')
    const body = JSON.parse(options.body)
    removals.push(body)
    if (!body.deleteGallery) return Response.json({ ok: false, code: 'GALLERY_DELETE_CONFIRMATION_REQUIRED' }, { status: 409 })
    return { ok: true }
  }, null, undefined, { confirm: message => !message.includes('永久删除') || confirmDeletion })
  onTestFinished(() => app.unmount())
  await app.flush()
  app.find(node => node.props?.['aria-label'] === '移除账号 主账号').props.onClick()
  await app.flush()
  assert.equal(app.confirmations.length, 2)
  assert.match(app.confirmations[1], /永久删除.*作品.*收藏.*无法撤销.*备份/)
  assert.deepEqual(removals, confirmDeletion ? [{ id: 'a' }, { id: 'a', deleteGallery: true }] : [{ id: 'a' }])
})
