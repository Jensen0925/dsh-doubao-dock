/** Offline browser regressions for host theme precedence and portal color tokens. */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'
import { chromium } from '@playwright/test'

let css
vm.runInNewContext(readFileSync(new URL('../client.js', import.meta.url), 'utf8'), {
  window: { __ModuleLoader__: { load(module) {
    const plugin = module.factory((id) => id === 'react-dom' ? { createPortal() {} } : { createElement() {} })
    css = plugin.__test.CSS
  } } },
})
assert.ok(css, '应能读取正式插件样式')

const fixture = `<!doctype html><html><head><style>
  :root { --host-marker: preserved; }
  body { margin: 24px; color: rgb(1, 2, 3); background: rgb(255, 255, 255); font-size: 17px; }
  body.fixture-dark-host { background: rgb(28, 29, 33); }
</style></head><body>
  <main class="dbd">
    <h1>主题回归</h1><h2>账号分区</h2>
    <div class="dbd-notice dbd-notice-warning">登录状态提示</div>
    <button class="dbd-btn dbd-btn-primary">添加账号</button>
    <input aria-label="账号名称" value="主题回归">
    <select aria-label="模型"><option>豆包工作</option></select>
    <span class="dbd-health"><i class="dbd-dot dbd-dot-good"></i>可用</span>
  </main>
  <span class="dbd-chip"><button class="dbd-chip-trigger">3,280 积分</button></span>
  <section class="dbd-credit-pop" style="position:fixed;top:320px;bottom:auto;right:24px">
    <div class="dbd-credit-head"><strong class="dbd-credit-title">账号与积分</strong><button id="refresh">刷新</button><button class="dbd-credit-manage">管理</button></div>
    <table class="dbd-credit-table"><thead><tr><th>账号</th><th>积分</th></tr></thead><tbody><tr><td><button class="dbd-credit-account"><span>日常开发</span></button></td><td>3,280</td></tr></tbody></table>
    <span class="dbd-credit-current">当前账号</span>
    <p class="dbd-credit-meta">更新于刚刚</p>
  </section>
</body></html>`
const selectors = ['.dbd', '.dbd input', '.dbd select', '.dbd-btn-primary', '.dbd-notice-warning', '.dbd-dot-good', '.dbd-chip', '.dbd-chip-trigger', '.dbd-credit-pop', '.dbd-credit-table th', '.dbd-credit-meta', '.dbd-credit-manage', '.dbd-credit-current']
const readableText = ['.dbd h1', '.dbd h2', '.dbd-chip-trigger', '.dbd-credit-title', '.dbd-credit-manage']
const checks = []
let browser

function luminance(rgb) {
  const values = rgb.match(/[\d.]+/g)?.slice(0, 3).map(Number)
  assert.equal(values?.length, 3, `应得到有效颜色：${rgb}`)
  const [r, g, b] = values.map((value) => {
    const channel = value / 255
    return channel <= .04045 ? channel / 12.92 : ((channel + .055) / 1.055) ** 2.4
  })
  return .2126 * r + .7152 * g + .0722 * b
}

function contrast(foreground, background) {
  const values = [luminance(foreground), luminance(background)].sort((a, b) => b - a)
  return (values[0] + .05) / (values[1] + .05)
}

try {
  browser = await chromium.launch({ ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : { channel: 'chrome' }), headless: true })
  const context = await browser.newContext({ viewport: { width: 960, height: 800 }, colorScheme: 'light', reducedMotion: 'reduce' })
  const page = await context.newPage()
  const errors = [], requests = []
  page.on('pageerror', (error) => errors.push(error.message))
  page.on('request', (request) => requests.push(request.url()))
  await context.route('**/*', (route) => route.abort('blockedbyclient'))
  await page.setContent(fixture)

  const hostState = () => page.evaluate(() => [document.documentElement, document.body].map((element) => {
    const style = getComputedStyle(element)
    return { color: style.color, background: style.backgroundColor, fontSize: style.fontSize, scheme: style.colorScheme, marker: style.getPropertyValue('--host-marker'), pluginToken: style.getPropertyValue('--dbd-bg') }
  }))
  const hostBefore = await hostState()
  await page.addStyleTag({ content: css })
  assert.deepEqual(await hostState(), hostBefore, '插件样式不得修改宿主正文、原生主题或根变量')

  async function setTheme(mode, system, legacy = null) {
    await page.emulateMedia({ colorScheme: system })
    await page.evaluate(({ mode, system, legacy }) => {
      const root = document.documentElement
      if (mode === null) root.removeAttribute('data-theme')
      else root.dataset.theme = mode
      root.classList.toggle('dark', legacy === 'html')
      document.body.classList.toggle('dark', legacy === 'body')
      const hostIsDark = mode === 'dark' || (mode === null && (legacy !== null || system === 'dark')) || (mode === 'auto' && system === 'dark')
      document.body.classList.toggle('fixture-dark-host', hostIsDark)
    }, { mode, system, legacy })
  }

  async function setPluginTheme(mode) {
    await page.evaluate((mode) => {
      for (const selector of ['.dbd', '.dbd-chip', '.dbd-credit-pop']) {
        const element = document.querySelector(selector)
        if (mode === null) element.removeAttribute('data-dbd-theme')
        else element.setAttribute('data-dbd-theme', mode)
      }
    }, mode)
  }

  async function palette() {
    return page.evaluate((selectors) => Object.fromEntries(selectors.map((selector) => {
      const style = getComputedStyle(document.querySelector(selector))
      return [selector, { color: style.color, background: style.backgroundColor, border: style.borderTopColor }]
    })), selectors)
  }

  async function textSurfaces() {
    return page.evaluate((selectors) => Object.fromEntries(selectors.map((selector) => {
      const element = document.querySelector(selector)
      const style = getComputedStyle(element)
      let surface = element
      let background = style.backgroundColor
      while (surface && surface !== document.documentElement && (background === 'transparent' || background === 'rgba(0, 0, 0, 0)')) {
        surface = surface.parentElement
        background = surface ? getComputedStyle(surface).backgroundColor : 'transparent'
      }
      return [selector, { color: style.color, background }]
    })), readableText)
  }

  function assertReadableSurfaces(surfaces, mode, label) {
    const expectedMainBackground = mode === 'light' ? 'rgb(255, 255, 255)' : 'rgb(28, 29, 33)'
    for (const selector of ['.dbd h1', '.dbd h2', '.dbd-chip-trigger']) {
      const surface = surfaces[selector]
      assert.equal(surface.background, expectedMainBackground, `${label}：${selector} 必须显示在插件 ${mode} 主题底色上`)
      assert.ok(contrast(surface.color, surface.background) >= 4.5, `${label}：${selector} 文字与实际背景的对比度必须达到 4.5:1`)
    }
    for (const selector of ['.dbd-credit-title', '.dbd-credit-manage']) {
      const surface = surfaces[selector]
      assert.ok(contrast(surface.color, surface.background) >= 4.5, `${label}：${selector} 文字与 portal 实际背景的对比度必须达到 4.5:1`)
    }
  }

  function assertReadableChipState(surfaces, mode, label) {
    const chip = surfaces['.dbd-chip-trigger']
    const allowedBackgrounds = mode === 'light'
      ? ['rgb(255, 255, 255)', 'rgb(246, 247, 248)']
      : ['rgb(28, 29, 33)', 'rgb(32, 33, 38)']
    assert.ok(allowedBackgrounds.includes(chip.background), `${label}：积分入口实际背景应使用 ${mode} 调色板中的底色，实际为 ${chip.background}`)
    assert.ok(contrast(chip.color, chip.background) >= 4.5, `${label}：积分入口文字与实际背景对比度必须达到 4.5:1`)
  }

  const baselines = {}
  await setPluginTheme('auto')
  for (const mode of ['light', 'dark']) {
    await setTheme(mode, mode)
    baselines[mode] = await palette()
    const colors = baselines[mode]
    assert.ok(contrast(colors['.dbd'].color, colors['.dbd input'].background) >= 4.5, `${mode} 设置文字应清晰可读`)
    assert.ok(contrast(colors['.dbd-credit-pop'].color, colors['.dbd-credit-pop'].background) >= 4.5, `${mode} body portal 必须有不透明背景和可读文字`)
    assert.ok(contrast(colors['.dbd-btn-primary'].color, colors['.dbd-btn-primary'].background) >= 4.5, `${mode} 主按钮文字应清晰可读`)
    assert.notEqual(colors['.dbd-notice-warning'].background, 'rgba(0, 0, 0, 0)', '警告提示应有主题背景')
    assert.equal(colors['.dbd-credit-pop'].color, colors['.dbd'].color, 'portal 与设置页应共享文字变量')
    assert.equal(colors['.dbd-chip'].color, colors['.dbd'].color, '积分入口与设置页应共享文字变量')
  }
  assert.ok(luminance(baselines.light['.dbd input'].background) > .8, '浅色模式应采用浅底色')
  assert.ok(luminance(baselines.dark['.dbd input'].background) < .1, '深色模式应采用深底色')
  assert.notDeepEqual(baselines.light, baselines.dark, '明暗主题必须有不同配色')
  checks.push('无宿主颜色变量时设置页、积分入口和 body portal 配色一致且对比度合格')

  await setPluginTheme('auto')
  for (const mode of ['light', 'dark']) {
    await setTheme(mode, mode)
    const colors = await palette()
    assert.equal(colors['.dbd'].background, 'rgba(0, 0, 0, 0)', `auto + ${mode} 宿主时设置页必须保持透明`)
    assert.equal(colors['.dbd-chip'].background, 'rgba(0, 0, 0, 0)', `auto + ${mode} 宿主时积分入口必须保持透明`)
    assert.equal(colors['.dbd-chip-trigger'].background, 'rgba(0, 0, 0, 0)', `auto + ${mode} 宿主时积分按钮必须保持透明`)
    assert.equal(colors['.dbd'].color, baselines[mode]['.dbd'].color, `auto + ${mode} 宿主时文字应跟随宿主配色`)
  }
  checks.push('auto 主题在明暗宿主下保持透明表面并跟随宿主配色')

  const explicitBaselines = {}
  for (const mode of ['light', 'dark']) {
    await setPluginTheme(mode)
    await setTheme(mode, mode)
    explicitBaselines[mode] = await palette()
  }

  for (const mode of ['light', 'dark']) {
    await setPluginTheme(mode)
    for (const host of [null, 'light', 'dark']) {
      for (const system of ['light', 'dark']) {
        for (const legacy of [null, 'html', 'body']) {
          await setTheme(host, system, legacy)
          const label = `插件主题=${mode}，宿主=${host ?? '无'}，系统=${system}，legacy=${legacy ?? '无'}`
          assert.deepEqual(await palette(), explicitBaselines[mode], `${label} 时必须忽略宿主配色`)
          const expectedMainBackground = mode === 'light' ? 'rgb(255, 255, 255)' : 'rgb(28, 29, 33)'
          const currentPalette = await palette()
          assert.equal(currentPalette['.dbd'].background, expectedMainBackground, `${label} 时设置页必须有显式主题底色`)
          assert.equal(currentPalette['.dbd-chip'].background, expectedMainBackground, `${label} 时积分入口必须有显式主题底色`)
          assertReadableSurfaces(await textSurfaces(), mode, label)
          const schemes = await page.locator('.dbd, .dbd input, .dbd select, .dbd-chip, .dbd-chip-trigger, .dbd-credit-pop').evaluateAll((elements) => elements.map((element) => getComputedStyle(element).colorScheme))
          assert.ok(schemes.every((scheme) => scheme === mode), `${label} 时设置根、原生控件、积分入口和 portal 必须保持显式 color-scheme；实际值：${schemes.join(', ')}`)
        }
      }
    }
  }
  checks.push('显式插件主题在 36 组宿主 data-theme、html.dark/body.dark、系统明暗组合中保持真实文字背景对比度，并同步设置根、原生控件、积分入口和 portal 的 color-scheme')

  for (const mode of ['light', 'dark']) {
    await setPluginTheme(mode)
    await setTheme(mode === 'light' ? 'dark' : 'light', mode === 'light' ? 'dark' : 'light', 'html')
    const trigger = page.locator('.dbd-chip-trigger')
    await trigger.evaluate((element) => element.removeAttribute('aria-expanded'))
    await page.mouse.move(0, 0)
    assertReadableChipState(await textSurfaces(), mode, `${mode} 积分入口 normal`)
    await trigger.hover()
    assertReadableChipState(await textSurfaces(), mode, `${mode} 积分入口 hover`)
    await trigger.evaluate((element) => element.setAttribute('aria-expanded', 'true'))
    assertReadableChipState(await textSurfaces(), mode, `${mode} 积分入口 expanded`)
    await trigger.evaluate((element) => element.removeAttribute('aria-expanded'))
    await page.mouse.move(0, 0)
  }
  checks.push('显式明暗主题的积分入口 normal、hover、expanded 状态均使用合适底色并保持文字对比度')

  await setPluginTheme(null)
  let cases = 0
  for (const mode of ['light', 'dark', 'auto', null]) {
    for (const system of ['light', 'dark']) {
      for (const legacy of [null, 'html', 'body']) {
        await setTheme(mode, system, legacy)
        const expected = mode === 'light' || mode === 'dark' ? mode : mode === null && legacy ? 'dark' : system
        assert.deepEqual(await palette(), baselines[expected], `data-theme=${mode}，系统=${system}，.dark=${legacy} 的主题优先级错误`)
        if (mode === 'light' || mode === 'dark') {
          const schemes = await page.locator('.dbd input, .dbd select, .dbd-credit-pop').evaluateAll((elements) => elements.map((element) => getComputedStyle(element).colorScheme))
          assert.ok(schemes.every((scheme) => scheme === mode), '显式主题必须同步控制原生表单和浮层 color-scheme')
        }
        cases++
      }
    }
  }
  checks.push(`${cases} 组主题优先级，包括显式主题覆盖系统、auto 忽略残留 .dark、缺省兼容 .dark`)

  await setTheme('auto', 'light', 'html')
  for (const system of ['dark', 'light', 'dark', 'light']) {
    await page.emulateMedia({ colorScheme: system })
    assert.deepEqual(await palette(), baselines[system], 'auto 应实时响应系统主题变化，无需重载页面')
  }
  checks.push('auto 在系统明暗切换后实时更新警告、控件和 portal')

  for (const mode of ['light', 'dark']) {
    await setTheme(mode, mode === 'light' ? 'dark' : 'light')
    const beforeHover = await page.locator('#refresh').evaluate((element) => getComputedStyle(element).backgroundColor)
    await page.locator('#refresh').hover()
    const afterHover = await page.locator('#refresh').evaluate((element) => getComputedStyle(element).backgroundColor)
    assert.notEqual(afterHover, beforeHover, `${mode} 浮层操作应有可见悬停反馈`)
    await page.mouse.move(0, 0)
  }
  checks.push('两种显式主题均有积分浮层悬停反馈')

  await page.evaluate(() => {
    const style = document.documentElement.style
    style.setProperty('--dsw-alias-bg-base', '#123456')
    style.setProperty('--dsw-alias-bg-overlay', '#254321')
    style.setProperty('--dsw-alias-label-primary', '#f9dcb2')
    style.setProperty('--dsw-alias-label-secondary', '#bada55')
    style.setProperty('--dsw-alias-border-l2', '#8192a3')
  })
  await setPluginTheme('auto')
  for (const mode of ['light', 'dark']) {
    await setTheme(mode, mode === 'light' ? 'dark' : 'light')
    const colors = await palette()
    assert.equal(colors['.dbd'].background, 'rgba(0, 0, 0, 0)', 'auto 模式有宿主颜色别名时设置页仍应透明')
    assert.equal(colors['.dbd-chip'].background, 'rgba(0, 0, 0, 0)', 'auto 模式有宿主颜色别名时积分入口仍应透明')
    assert.equal(colors['.dbd-chip-trigger'].background, 'rgba(0, 0, 0, 0)', 'auto 模式有宿主颜色别名时积分按钮仍应透明')
    assert.equal(colors['.dbd input'].background, 'rgb(18, 52, 86)', 'auto 模式宿主背景别名应优先')
    assert.equal(colors['.dbd-credit-pop'].background, 'rgb(37, 67, 33)', 'auto 模式 portal 应使用宿主浮层背景别名')
    for (const selector of ['.dbd', '.dbd-chip', '.dbd-credit-pop', '.dbd-credit-manage']) assert.equal(colors[selector].color, 'rgb(249, 220, 178)', `${selector} 在 auto 模式应使用宿主正文别名`)
    assert.equal(colors['.dbd-credit-meta'].color, 'rgb(186, 218, 85)', 'auto 模式浮层次要文字应使用宿主别名')
    assert.equal(colors['.dbd input'].border, 'rgb(129, 146, 163)', 'auto 模式表单边框应使用宿主别名')
    assert.equal(colors['.dbd-notice-warning'].background, baselines[mode]['.dbd-notice-warning'].background, '未提供的宿主颜色仍应按当前主题兜底')
  }
  checks.push('auto 模式部分宿主颜色别名优先，缺失颜色按当前主题兜底')

  for (const mode of ['light', 'dark']) {
    await setPluginTheme(mode)
    await setTheme(mode === 'light' ? 'dark' : 'light', mode === 'light' ? 'dark' : 'light')
    const colors = await palette()
    assert.notEqual(colors['.dbd input'].background, 'rgb(18, 52, 86)', `显式 ${mode} 不得继续使用宿主深色背景`)
    assert.notEqual(colors['.dbd'].color, 'rgb(249, 220, 178)', `显式 ${mode} 不得继续使用宿主文字色`)
    assert.equal(colors['.dbd input'].background, baselines[mode]['.dbd input'].background, `显式 ${mode} 必须使用固定插件配色`)
  }
  checks.push('显式插件主题完全忽略宿主颜色别名')
  await setTheme(null, 'light', null)
  assert.deepEqual(await hostState(), hostBefore, '整个主题切换过程不得污染宿主样式与插件变量作用域')
  assert.deepEqual(errors, [], '主题测试不得产生页面脚本错误')
  assert.deepEqual(requests, [], '主题测试必须完全离线')
  console.log(JSON.stringify({ ok: true, checks }, null, 2))
} finally {
  await browser?.close()
}
