/** Only the verified Doubao profile is used to locate an existing desktop menu entry. */
export interface DesktopAccountTarget { userId: string; nickname?: string; avatarUrl?: string }
export type DesktopAccountSelection = 'selected' | 'uncertain' | 'not-found' | 'ambiguous' | 'unavailable'

/**
 * One synchronous UI step per evaluation. No delayed click survives a cancelled
 * request. The calling client must verify the selected user independently.
 */
export function accountMenuProgram(target: DesktopAccountTarget, open: boolean): string {
  // Never embed an avatar's signed query string or a local account label.
  let avatar = ''
  try { avatar = new URL(target.avatarUrl ?? '').pathname.split('/').at(-1)?.split('~')[0] ?? '' } catch { /* optional */ }
  return `(() => {
    const page = new URL(window.location.href)
    const desktop = (page.hostname === 'doubao-chat' && ['chrome:', 'doubao:'].includes(page.protocol))
      || (page.hostname === 'doubaowork-chat' && ['chrome:', 'doubaowork:'].includes(page.protocol))
    if (!desktop || page.port || page.username || page.password || window.top !== window) return 'unavailable'
    const visible = el => el.getClientRects().length > 0 && getComputedStyle(el).visibility === 'visible'
      && !el.closest('[hidden],[inert],[aria-hidden="true"]')
    const enabled = el => !el.matches('[aria-disabled="true"],[disabled],[data-disabled]:not([data-disabled="false"])')
    const find = (root, selector) => Array.from(root.querySelectorAll(selector)).filter(visible)
    const content = 'article,[contenteditable="true"],[role="log"],[role="textbox"]'
    if (find(document, '[role="dialog"],[role="alertdialog"]').length) return 'unavailable'
    const menus = find(document, '[role="menu"]')
    if (!menus.length) {
      if (!${open}) return 'waiting'
      const triggers = find(document, '[aria-haspopup="menu"],[aria-haspopup="true"]')
        .filter(el => enabled(el) && el.querySelector('img') && !el.closest(content) && !el.matches('a')
          && (el.closest('aside,nav,[role="navigation"]') || el.parentElement?.querySelector('[aria-label="设置"],[title="设置"]')
            || /^(⇧⌘,|Shift\\+Cmd\\+,|Ctrl\\+Shift\\+,)$/.test(el.title)))
      if (triggers.length !== 1) return 'unavailable'
      const trigger = triggers[0]
      if (trigger.getAttribute('aria-expanded') !== 'true') {
        const event = { bubbles: true, cancelable: true, pointerType: 'mouse', button: 0, isPrimary: true }
        const followClick = trigger.dispatchEvent(new PointerEvent('pointerdown', event))
        trigger.dispatchEvent(new PointerEvent('pointerup', event))
        if (followClick && trigger.getAttribute('aria-expanded') !== 'true') trigger.click()
      }
      return 'waiting'
    }
    if (menus.length !== 1 || menus[0].closest(content)) return 'unavailable'
    const menu = menus[0]
    const rows = find(menu, '[role="menuitem"],[role="menuitemradio"]').filter(row => row.closest('[role="menu"]') === menu)
    const label = row => row.innerText.trim()
    if (!rows.some(row => label(row) === '退出登录') || !rows.some(row => ['添加账号','设置'].includes(label(row)))) return 'unavailable'
    // The client's avatar menu also contains settings, subscription and sign-out
    // commands. Only an avatar row can ever be the target of this click.
    const commands = new Set(['添加账号','退出登录','设置','外观设置','检查更新','帮助与更多'])
    const accounts = rows.filter(row => row.querySelector('img[alt="avatar" i]') && !row.matches('a,[aria-haspopup]') &&
      !row.querySelector('a,button,[role="button"],[role="menuitem"]') && !commands.has(label(row)))
    const userId = ${JSON.stringify(target.userId)}
    const nickname = ${JSON.stringify(target.nickname ?? '')}
    const avatar = ${JSON.stringify(avatar)}
    const ids = row => [row.getAttribute('data-user-id'), row.getAttribute('data-uid')].filter(Boolean)
    const exact = accounts.filter(row => ids(row).includes(userId))
    // Account names can be followed by a subscription badge in the same
    // text block. Never match the badge, a substring, or the local alias.
    const name = row => {
      const text = document.createTreeWalker(row, NodeFilter.SHOW_TEXT)
      for (let node; node = text.nextNode();) {
        if (node.data.trim() && !node.parentElement.closest('svg') && visible(node.parentElement)) return node.data.trim()
      }
    }
    const names = accounts.filter(row => nickname && name(row) === nickname)
    const candidates = exact.length ? exact : names
    if (candidates.length > 1) return 'ambiguous'
    const row = candidates[0]
    if (!row) return 'not-found'
    if (commands.has(name(row))) return 'unavailable'
    if (!enabled(row) || row.getAttribute('aria-checked') === 'true') return 'unavailable'
    if (ids(row).some(id => id !== userId)) return 'ambiguous'
    if (!exact.length) {
      const image = row.querySelector('img[alt="avatar" i]')
      const src = image.currentSrc || image.src
      if (avatar && (!src.startsWith('https://') || new URL(src).pathname.split('/').pop().split('~')[0] !== avatar)) return 'ambiguous'
    }
    row.click()
    return 'selected'
  })()`
}
