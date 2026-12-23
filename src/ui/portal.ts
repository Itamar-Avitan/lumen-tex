// Viewport-clamped popover/menu positioning helper & shared dismissal coordinator for portaled floating UI.

const activeFloatingPopups = new Map<object, () => void>()

/** Registers a floating popup/menu as open and dismisses any other currently open floating popup/menu. */
export function notifyFloatingPopupOpened(token: object, closeFn: () => void): void {
  for (const [otherToken, otherClose] of [...activeFloatingPopups.entries()]) {
    if (otherToken === token) continue
    activeFloatingPopups.delete(otherToken)
    try {
      otherClose()
    } catch {
      // Ignore cleanup errors on detached/destroyed popups
    }
  }
  activeFloatingPopups.set(token, closeFn)
}

/** Unregisters a floating popup/menu when it closes or its host controller is destroyed. */
export function unregisterFloatingPopup(token: object): void {
  activeFloatingPopups.delete(token)
}

/** Closes all currently registered floating popups/menus. */
export function dismissAllFloatingPopups(): void {
  for (const [token, closeFn] of [...activeFloatingPopups.entries()]) {
    activeFloatingPopups.delete(token)
    try {
      closeFn()
    } catch {
      // Ignore
    }
  }
}

export interface AnchorPositionOptions {
  align?: 'left' | 'right'
  gap?: number
  margin?: number
}

export function getPortalRoot(anchor: HTMLElement): HTMLElement {
  return anchor.closest<HTMLElement>('.lt-app') ?? document.body
}

export function positionAnchoredPopup(
  popup: HTMLElement,
  anchor: HTMLElement,
  opts: AnchorPositionOptions = {}
): void {
  const gap = opts.gap ?? 4
  const margin = opts.margin ?? 8
  const align = opts.align ?? 'right'

  const rect = anchor.getBoundingClientRect()
  const vw = window.innerWidth || document.documentElement.clientWidth || 1024
  const vh = window.innerHeight || document.documentElement.clientHeight || 768

  popup.style.position = 'fixed'
  const popRect = popup.getBoundingClientRect()
  const popW = popRect.width || popup.offsetWidth || 220
  const popH = popRect.height || popup.offsetHeight || 0

  let left = align === 'right' ? rect.right - popW : rect.left
  if (left + popW > vw - margin) {
    left = Math.max(margin, vw - popW - margin)
  }
  left = Math.max(margin, left)

  let top = rect.bottom + gap
  if (popH > 0 && top + popH > vh - margin && rect.top - popH - gap >= margin) {
    top = rect.top - popH - gap
  }
  top = Math.max(margin, Math.min(top, Math.max(margin, vh - margin - 40)))

  popup.style.left = `${Math.round(left)}px`
  popup.style.top = `${Math.round(top)}px`
  popup.style.right = 'auto'
  popup.style.bottom = 'auto'
}
