// Accessible WAI-ARIA floating context menu for the editor.
import { notifyFloatingPopupOpened, unregisterFloatingPopup } from './portal'

export type ContextMenuItem =
  | { kind: 'separator' }
  | {
      kind?: 'item' | 'checkbox'
      id: string
      label: string
      shortcut?: string
      checked?: boolean
      disabled?: boolean
      reason?: string
      onSelect: () => void | Promise<void>
    }

export interface ContextMenuOptions {
  container?: HTMLElement | null
  scrollEl?: HTMLElement | null
  ariaLabel?: string
  onClose?: (activated: boolean) => void
}

export interface ContextMenuHandle {
  element: HTMLElement
  close: () => void
}

export function openContextMenu(
  items: readonly ContextMenuItem[],
  coords: { x: number; y: number },
  options: ContextMenuOptions = {}
): ContextMenuHandle {
  const menu = document.createElement('div')
  menu.className = 'lt-context-menu'
  menu.setAttribute('role', 'menu')
  if (options.ariaLabel) menu.setAttribute('aria-label', options.ariaLabel)
  menu.style.position = 'fixed'
  menu.style.zIndex = '1000'
  menu.style.left = `${Math.round(coords.x)}px`
  menu.style.top = `${Math.round(coords.y)}px`

  const itemEls: HTMLButtonElement[] = []
  const popupToken = {}
  let closed = false

  const cleanupAndClose = (activated: boolean) => {
    if (closed) return
    closed = true
    unregisterFloatingPopup(popupToken)
    window.removeEventListener('pointerdown', onOutsidePointerDown, true)
    window.removeEventListener('blur', onWindowBlur)
    options.scrollEl?.removeEventListener('scroll', onScroll)
    menu.remove()
    options.onClose?.(activated)
  }

  const activate = (el: HTMLButtonElement, item: Exclude<ContextMenuItem, { kind: 'separator' }>) => {
    if (item.disabled || el.getAttribute('aria-disabled') === 'true') return
    cleanupAndClose(true)
    void item.onSelect()
  }

  for (const item of items) {
    if (item.kind === 'separator') {
      const sep = document.createElement('div')
      sep.className = 'lt-context-menu-sep'
      sep.setAttribute('role', 'separator')
      menu.append(sep)
      continue
    }

    const btn = document.createElement('button')
    btn.type = 'button'
    btn.className = 'lt-context-menu-item'
    btn.dataset.menuId = item.id
    const isCheckbox = item.kind === 'checkbox'
    btn.setAttribute('role', isCheckbox ? 'menuitemcheckbox' : 'menuitem')
    btn.tabIndex = -1
    if (isCheckbox) btn.setAttribute('aria-checked', item.checked ? 'true' : 'false')
    if (item.shortcut) btn.setAttribute('aria-keyshortcuts', item.shortcut)
    if (item.disabled) {
      btn.setAttribute('aria-disabled', 'true')
      btn.classList.add('is-disabled')
      if (item.reason) btn.title = item.reason
    } else if (item.shortcut) {
      btn.title = `${item.label} (${item.shortcut})`
    }

    if (isCheckbox) {
      const check = document.createElement('span')
      check.className = 'lt-context-menu-check'
      check.setAttribute('aria-hidden', 'true')
      check.textContent = item.checked ? '✓' : ''
      btn.append(check)
    }

    const labelSpan = document.createElement('span')
    labelSpan.className = 'lt-context-menu-label'
    labelSpan.textContent = item.label
    btn.append(labelSpan)

    if (item.shortcut) {
      const scSpan = document.createElement('span')
      scSpan.className = 'lt-context-menu-shortcut'
      scSpan.setAttribute('aria-hidden', 'true')
      scSpan.textContent = item.shortcut
      btn.append(scSpan)
    }

    btn.addEventListener('mousedown', (e) => {
      e.preventDefault()
    })
    btn.addEventListener('click', (e) => {
      e.preventDefault()
      activate(btn, item)
    })
    btn.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault()
        activate(btn, item)
      }
    })
    btn.addEventListener('pointerenter', () => {
      if (!item.disabled) btn.focus({ preventScroll: true })
    })

    menu.append(btn)
    itemEls.push(btn)
  }

  const moveFocus = (startIdx: number, step: 1 | -1) => {
    if (itemEls.length === 0) return
    for (let i = 0; i < itemEls.length; i += 1) {
      const idx = (startIdx + step * i + itemEls.length) % itemEls.length
      if (itemEls[idx].getAttribute('aria-disabled') !== 'true') {
        itemEls[idx].focus({ preventScroll: true })
        return
      }
    }
  }

  menu.addEventListener('keydown', (e) => {
    const activeEl = document.activeElement as HTMLButtonElement | null
    const currentIdx = activeEl ? itemEls.indexOf(activeEl) : -1
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      moveFocus(currentIdx < 0 ? 0 : currentIdx + 1, 1)
    } else if (e.key === 'ArrowUp') {
      e.preventDefault()
      moveFocus(currentIdx < 0 ? itemEls.length - 1 : currentIdx - 1, -1)
    } else if (e.key === 'Home') {
      e.preventDefault()
      moveFocus(0, 1)
    } else if (e.key === 'End') {
      e.preventDefault()
      moveFocus(itemEls.length - 1, -1)
    } else if (e.key === 'Escape' || e.key === 'Tab') {
      e.preventDefault()
      cleanupAndClose(false)
    }
  })

  const onOutsidePointerDown = (e: PointerEvent) => {
    const target = e.target as Node | null
    if (target && menu.contains(target)) return
    cleanupAndClose(false)
  }
  const onWindowBlur = () => cleanupAndClose(false)
  const onScroll = () => cleanupAndClose(false)

  const parent = options.container ?? document.body
  parent.append(menu)
  notifyFloatingPopupOpened(popupToken, () => cleanupAndClose(false))

  // Viewport clamping & flip
  const rect = menu.getBoundingClientRect()
  const vw = window.innerWidth || document.documentElement.clientWidth
  const vh = window.innerHeight || document.documentElement.clientHeight
  const x = Math.max(4, Math.min(coords.x, vw - rect.width - 4))
  const y = coords.y + rect.height > vh ? Math.max(4, coords.y - rect.height) : Math.max(4, coords.y)
  menu.style.left = `${Math.round(x)}px`
  menu.style.top = `${Math.round(y)}px`

  window.addEventListener('pointerdown', onOutsidePointerDown, true)
  window.addEventListener('blur', onWindowBlur)
  options.scrollEl?.addEventListener('scroll', onScroll, { passive: true })

  // Focus first enabled item for keyboard accessibility
  moveFocus(0, 1)

  return {
    element: menu,
    close: () => cleanupAndClose(false)
  }
}
