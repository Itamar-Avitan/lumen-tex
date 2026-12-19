export interface DialogFocusTrapOptions {
  initialFocus?: HTMLElement | (() => HTMLElement | null)
  restoreFocusTo?: HTMLElement | null
  onClose?: () => void
}

const FOCUSABLE_SELECTOR = [
  'a[href]',
  'area[href]',
  'button:not([disabled])',
  'input:not([disabled]):not([type="hidden"])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
  '[contenteditable]:not([contenteditable="false"])'
].join(',')

function isElementVisible(el: HTMLElement, stopAt?: HTMLElement): boolean {
  let cur: HTMLElement | null = el
  while (cur) {
    if (cur.hidden || cur.hasAttribute('hidden') || cur.getAttribute('aria-hidden') === 'true') {
      return false
    }
    if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
      const style = window.getComputedStyle(cur)
      if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse') {
        return false
      }
    }
    if (cur === stopAt) break
    cur = cur.parentElement
  }
  return true
}

function getFocusableDescendants(dialogEl: HTMLElement): HTMLElement[] {
  const candidates = dialogEl.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)
  const out: HTMLElement[] = []
  for (const el of candidates) {
    if (el.hasAttribute('disabled')) continue
    if (el.tabIndex < 0) continue
    if (!isElementVisible(el, dialogEl)) continue
    out.push(el)
  }
  return out
}

function readElementZIndex(el: HTMLElement): number | null {
  let raw = ''
  if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
    raw = window.getComputedStyle(el).zIndex ?? ''
  }
  if ((!raw || raw === 'auto') && el.style?.zIndex) {
    raw = el.style.zIndex
  }
  if (!raw || raw === 'auto') return null
  const n = Number(raw)
  return Number.isFinite(n) ? n : null
}

function getEffectiveZIndex(el: HTMLElement): number {
  const chain: HTMLElement[] = []
  let cur: HTMLElement | null = el
  const body = typeof document !== 'undefined' ? document.body : null
  const docEl = typeof document !== 'undefined' ? document.documentElement : null
  while (cur && cur !== body && cur !== docEl) {
    chain.push(cur)
    cur = cur.parentElement
  }
  // Outermost explicit z-index under document.body establishes the stacking context against sibling modals.
  for (let i = chain.length - 1; i >= 0; i -= 1) {
    const z = readElementZIndex(chain[i])
    if (z !== null) return z
  }
  return 0
}

function isTopmostActiveDialog(dialogEl: HTMLElement): boolean {
  if (!dialogEl.isConnected || !isElementVisible(dialogEl)) return false
  // If another visible aria-modal dialog is nested inside dialogEl, yield to it.
  const nested = dialogEl.querySelectorAll<HTMLElement>('[aria-modal="true"]')
  for (const child of nested) {
    if (child !== dialogEl && isElementVisible(child, dialogEl)) {
      return false
    }
  }
  if (typeof document === 'undefined') return true
  const searchRoot = document.body ?? document.documentElement
  if (!searchRoot || typeof searchRoot.querySelectorAll !== 'function') return true
  const allModals = searchRoot.querySelectorAll<HTMLElement>('[aria-modal="true"]')
  let topmost: HTMLElement | null = null
  let topmostZ = -Infinity
  for (const candidate of allModals) {
    if (!candidate.isConnected || !isElementVisible(candidate)) continue
    const z = getEffectiveZIndex(candidate)
    if (topmost === null || z >= topmostZ) {
      topmost = candidate
      topmostZ = z
    }
  }
  return topmost === null || topmost === dialogEl
}

export function mountDialogFocusTrap(
  dialogEl: HTMLElement,
  options?: DialogFocusTrapOptions
): { focusInitial(): void; destroy(): void } {
  const restoreTarget =
    options?.restoreFocusTo !== undefined
      ? options.restoreFocusTo
      : typeof document !== 'undefined' && document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null

  let destroyed = false

  const focusInitial = () => {
    if (destroyed || !dialogEl.isConnected || !isElementVisible(dialogEl)) return
    const requested =
      typeof options?.initialFocus === 'function' ? options.initialFocus() : options?.initialFocus
    if (requested && requested.isConnected && dialogEl.contains(requested) && isElementVisible(requested, dialogEl)) {
      requested.focus({ preventScroll: true })
      return
    }
    const focusables = getFocusableDescendants(dialogEl)
    if (focusables.length > 0) {
      focusables[0].focus({ preventScroll: true })
      return
    }
    if (!dialogEl.hasAttribute('tabindex')) {
      dialogEl.setAttribute('tabindex', '-1')
    }
    dialogEl.focus({ preventScroll: true })
  }

  const onKeyDown = (e: KeyboardEvent) => {
    if (destroyed || !isTopmostActiveDialog(dialogEl)) return

    if (e.key === 'Escape') {
      if (options?.onClose) {
        e.preventDefault()
        e.stopPropagation()
        options.onClose()
      }
      return
    }

    if (e.key !== 'Tab') return
    const active = typeof document !== 'undefined' ? document.activeElement : null
    const inside = active instanceof Node && (active === dialogEl || dialogEl.contains(active))
    // Only intercept Tab if focus is inside this dialog or no other visible modal holds focus
    if (!inside) {
      const anyOtherModalFocused =
        active instanceof HTMLElement &&
        Boolean(active.closest('[aria-modal="true"]')) &&
        active.closest('[aria-modal="true"]') !== dialogEl
      if (anyOtherModalFocused) return
    }

    e.preventDefault()
    const focusables = getFocusableDescendants(dialogEl)
    if (focusables.length === 0) {
      if (!dialogEl.hasAttribute('tabindex')) dialogEl.setAttribute('tabindex', '-1')
      dialogEl.focus({ preventScroll: true })
      return
    }

    const first = focusables[0]
    const last = focusables[focusables.length - 1]
    const idx = active instanceof HTMLElement ? focusables.indexOf(active) : -1

    if (e.shiftKey) {
      const next = idx <= 0 ? last : focusables[idx - 1]
      next.focus({ preventScroll: true })
    } else {
      const next = idx === -1 || idx >= focusables.length - 1 ? first : focusables[idx + 1]
      next.focus({ preventScroll: true })
    }
  }

  if (typeof window !== 'undefined') {
    window.addEventListener('keydown', onKeyDown, true)
  }

  return {
    focusInitial,
    destroy() {
      if (destroyed) return
      destroyed = true
      if (typeof window !== 'undefined') {
        window.removeEventListener('keydown', onKeyDown, true)
      }
      if (restoreTarget && restoreTarget.isConnected && isElementVisible(restoreTarget)) {
        try {
          restoreTarget.focus({ preventScroll: true })
        } catch {
          // Ignore focus restoration errors
        }
      }
    }
  }
}
