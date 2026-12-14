/** Offline desktop menu regression using real DOM events, with a synthetic internal URL. */
import assert from 'node:assert/strict'
import { accountMenuProgram } from '../src/doubao/account-menu.ts'

export async function smokeAccountMenu(browser) {
  const page = await browser.newPage()
  try {
    await page.route('**/*', route => route.abort())
    const target = { userId: 'B', nickname: '共享空间', avatarUrl: 'https://offline.invalid/avatar-b~large?private=ignored' }
    const run = async (profile = target, open = false, href = 'chrome://doubao-chat/chat/') => {
      const code = accountMenuProgram(profile, open)
      assert.doesNotMatch(code, /private=ignored/)
      return page.evaluate(`(() => {
        const window = { location: { href: ${JSON.stringify(href)} } }
        window.top = window
        return ${code}
      })()`)
    }
    const row = (text, attrs = '') => `<div role="menuitem" ${attrs}><img alt="avatar" src="https://offline.invalid/avatar-b~small"><div>${text}<span>免费体验</span></div></div>`
    const fixture = async (rows, wrapper = 'div') => {
      await page.setContent(`
        <article><button aria-haspopup="menu"><img alt="avatar">消息里的按钮</button></article>
        <div><button aria-haspopup="menu" id="profile"><img>当前用户</button><button aria-label="设置"></button></div>
        <${wrapper}><div role="menu" hidden>
          <div role="menuitem"><img alt="icon">设置</div>
          <div role="menuitem"><img alt="icon">帮助与更多</div>
          ${rows}
          <div role="menuitem"><img alt="avatar">添加账号</div>
          <div role="menuitem"><img alt="avatar">退出登录</div>
        </div></${wrapper}>`)
      await page.evaluate(() => {
        window.clicked = []
        document.onclick = event => {
          if (event.target.id === 'profile') document.querySelector('[role=menu]').hidden = false
          else window.clicked.push(event.target.innerText)
        }
      })
    }
    const clicked = () => page.evaluate(() => window.clicked)
    await fixture(row('共享空间 2') + row(target.nickname))
    assert.equal(await run(target, true, 'https://www.doubao.com/chat/'), 'unavailable')
    assert.equal(await run(target, true, 'chrome://doubao-chat.invalid/'), 'unavailable')
    assert.equal(await run(), 'waiting', 'a later step must never reopen the menu')
    assert.equal(await run(target, true), 'waiting')
    for (const nickname of ['添加账号', '退出登录', '帮助与更多', '免费体验', '共享']) {
      assert.equal(await run({ ...target, nickname }), 'not-found')
    }
    assert.equal(await run({ ...target, avatarUrl: 'https://offline.invalid/other' }), 'ambiguous')
    assert.deepEqual(await clicked(), [])
    assert.equal(await run(), 'selected')
    assert.deepEqual(await clicked(), ['共享空间免费体验'])
    for (const [rows, status, wrapper] of [
      [row(target.nickname) + row(target.nickname), 'ambiguous'],
      [row(target.nickname, 'data-user-id="A"'), 'ambiguous'],
      [row(target.nickname, 'data-user-id="B" data-uid="A"'), 'ambiguous'],
      [row(target.nickname, 'aria-disabled="true"'), 'unavailable'],
      [row(target.nickname, 'hidden'), 'not-found'],
      [row(target.nickname), 'unavailable', 'article'],
      [row('已改名', 'data-user-id="B"'), 'selected'],
    ]) {
      await fixture(rows, wrapper)
      assert.equal(await run(target, true), 'waiting')
      assert.equal(await run(target, false, 'chrome://doubaowork-chat/chat/'), status)
      assert.equal((await clicked()).length, status === 'selected' ? 1 : 0)
    }
  } finally { await page.close() }
}
