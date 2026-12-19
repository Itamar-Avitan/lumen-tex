// Isolated-frame-safe clipboard utilities.
// In Orca's isolated plugin frames (`orca-plugin-frame://`), navigator.clipboard permission requests
// are denied, while `document.execCommand('copy')` works inside a user click/key gesture.

export function isOrcaIsolatedFrame(): boolean {
  return typeof location !== 'undefined' && location.protocol === 'orca-plugin-frame:'
}

/**
 * Whether programmatic clipboard reading (`navigator.clipboard.readText`) is permitted.
 * Always false in Orca isolated frames (users can still paste natively with Cmd/Ctrl+V).
 */
export function canReadClipboardText(): boolean {
  if (isOrcaIsolatedFrame()) return false
  return typeof navigator !== 'undefined' && typeof navigator.clipboard?.readText === 'function'
}

function copyViaExecCommand(text: string): boolean {
  if (typeof document === 'undefined' || typeof document.execCommand !== 'function') return false
  const body = document.body
  if (!body) return false

  const activeEl =
    typeof HTMLElement !== 'undefined' && document.activeElement instanceof HTMLElement ? document.activeElement : null
  const ta = document.createElement('textarea')
  ta.value = text
  ta.setAttribute('readonly', '')
  ta.setAttribute('aria-hidden', 'true')
  ta.style.position = 'fixed'
  ta.style.top = '-9999px'
  ta.style.left = '-9999px'
  ta.style.opacity = '0'
  ta.style.pointerEvents = 'none'
  body.append(ta)

  let ok = false
  try {
    ta.focus({ preventScroll: true })
    ta.select()
    ta.setSelectionRange(0, text.length)
    ok = Boolean(document.execCommand('copy'))
  } catch {
    ok = false
  } finally {
    ta.remove()
    try {
      activeEl?.focus({ preventScroll: true })
    } catch {
      // Ignore focus restore errors
    }
  }
  return ok
}

/**
 * Copy plain text to the system clipboard inside a user gesture.
 * Uses `document.execCommand('copy')` first (works in Orca isolated frames) and falls back to
 * `navigator.clipboard.writeText` where permitted.
 */
export async function copyTextToClipboard(text: string): Promise<boolean> {
  if (copyViaExecCommand(text)) return true
  if (typeof navigator !== 'undefined' && typeof navigator.clipboard?.writeText === 'function') {
    try {
      await navigator.clipboard.writeText(text)
      return true
    } catch {
      return false
    }
  }
  return false
}
