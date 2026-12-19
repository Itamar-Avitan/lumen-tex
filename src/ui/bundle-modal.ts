// Export Submission Package (.zip) options modal for Lumen TeX.
import { uiText } from '../i18n/index'
import { mountDialogFocusTrap } from './dialog-trap'
import { createIcon } from './icons'

export interface ExportBundleOptionsPayload {
  stripComments: boolean
  excludeUnused: boolean
  includeBbl: boolean
}

export interface ExportBundleResultSummary {
  ok: boolean
  filename?: string
  fileCount?: number
  omittedUnused?: string[]
  strippedFiles?: number
  includedBbl?: boolean
  warnings?: string[]
  message?: string
}

export interface BundleModalOptions {
  onExport: (opts: ExportBundleOptionsPayload) => Promise<ExportBundleResultSummary>
  onClose?: () => void
}

export interface BundleModalController {
  open(): void
  close(): void
  isOpen(): boolean
  refreshLocale?(): void
  destroy(): void
}

export function createBundleModal(options: BundleModalOptions): BundleModalController {
  const backdrop = document.createElement('div')
  backdrop.className = 'lt-wizard-backdrop lt-modal-backdrop'
  backdrop.hidden = true

  const dialog = document.createElement('div')
  dialog.className = 'lt-wizard-dialog lt-bundle-dialog'
  dialog.setAttribute('role', 'dialog')
  dialog.setAttribute('aria-modal', 'true')
  dialog.setAttribute('aria-label', uiText('exportBundleTitle'))

  const header = document.createElement('div')
  header.className = 'lt-drawer-header'
  const titleEl = document.createElement('span')
  titleEl.className = 'lt-drawer-title'
  const titleText = document.createTextNode(uiText('exportBundleTitle'))
  titleEl.append(createIcon('archive'), titleText)
  const spacer = document.createElement('span')
  spacer.className = 'lt-spacer'
  const closeBtn = document.createElement('button')
  closeBtn.type = 'button'
  closeBtn.className = 'lt-icon-btn'
  closeBtn.setAttribute('aria-label', uiText('closeNamed', { name: uiText('exportBundleTitle') }))
  closeBtn.title = uiText('closeLabel')
  closeBtn.append(createIcon('close'))
  header.append(titleEl, spacer, closeBtn)

  const body = document.createElement('div')
  body.className = 'lt-wizard-body lt-bundle-body'

  const makeOptionRow = (labelText: string, defaultChecked: boolean) => {
    const label = document.createElement('label')
    label.className = 'lt-checkbox-label lt-bundle-option'
    const cb = document.createElement('input')
    cb.type = 'checkbox'
    cb.checked = defaultChecked
    const textNode = document.createTextNode(labelText)
    label.append(cb, textNode)
    return { label, cb, textNode }
  }

  const stripOpt = makeOptionRow(uiText('exportBundleStripComments'), true)
  const excludeOpt = makeOptionRow(uiText('exportBundleExcludeUnused'), true)
  const bblOpt = makeOptionRow(uiText('exportBundleIncludeBbl'), true)

  const statusLine = document.createElement('div')
  statusLine.className = 'lt-inline-status'
  statusLine.hidden = true

  body.append(stripOpt.label, excludeOpt.label, bblOpt.label, statusLine)

  const footer = document.createElement('div')
  footer.className = 'lt-merge-footer'
  const cancelBtn = document.createElement('button')
  cancelBtn.type = 'button'
  cancelBtn.className = 'lt-btn lt-btn-sm'
  cancelBtn.textContent = uiText('cancel')

  const exportBtn = document.createElement('button')
  exportBtn.type = 'button'
  exportBtn.className = 'lt-btn lt-btn-sm lt-primary-btn'
  const exportBtnText = document.createTextNode(uiText('exportBundleCreateBtn'))
  exportBtn.append(createIcon('archive'), exportBtnText)

  footer.append(cancelBtn, exportBtn)
  dialog.append(header, body, footer)
  backdrop.append(dialog)

  let openState = false
  let busy = false
  let focusTrap: ReturnType<typeof mountDialogFocusTrap> | null = null

  function setStatus(text: string | null, tone: 'idle' | 'running' | 'ready' | 'failed' = 'idle'): void {
    if (!text) {
      statusLine.hidden = true
      statusLine.textContent = ''
      return
    }
    statusLine.hidden = false
    statusLine.className = `lt-inline-status is-${tone}`
    statusLine.textContent = text
  }

  function close(): void {
    if (!openState || busy) return
    openState = false
    backdrop.hidden = true
    focusTrap?.destroy()
    focusTrap = null
    options.onClose?.()
  }

  async function runExport(): Promise<void> {
    if (busy) return
    busy = true
    exportBtn.disabled = true
    cancelBtn.disabled = true
    closeBtn.disabled = true
    setStatus(uiText('loadingPreview'), 'running')
    try {
      const res = await options.onExport({
        stripComments: stripOpt.cb.checked,
        excludeUnused: excludeOpt.cb.checked,
        includeBbl: bblOpt.cb.checked
      })
      if (res.ok) {
        setStatus(
          uiText('exportBundleDone', {
            fileCount: res.fileCount ?? 0,
            filename: res.filename ?? 'submission.zip'
          }),
          'ready'
        )
        busy = false
        close()
        return
      }
      setStatus(res.message || uiText('copyFailed'), 'failed')
    } catch (err) {
      setStatus(err instanceof Error ? err.message : String(err), 'failed')
    } finally {
      busy = false
      exportBtn.disabled = false
      cancelBtn.disabled = false
      closeBtn.disabled = false
    }
  }

  closeBtn.addEventListener('click', close)
  cancelBtn.addEventListener('click', close)
  exportBtn.addEventListener('click', () => void runExport())
  backdrop.addEventListener('mousedown', (e) => {
    if (e.target === backdrop) close()
  })

  function open(): void {
    if (!backdrop.isConnected) document.body.append(backdrop)
    openState = true
    busy = false
    setStatus(null)
    backdrop.hidden = false
    focusTrap?.destroy()
    focusTrap = mountDialogFocusTrap(dialog, {
      initialFocus: exportBtn,
      onClose: close
    })
    requestAnimationFrame(() => focusTrap?.focusInitial())
  }

  return {
    open,
    close,
    isOpen: () => openState,
    refreshLocale() {
      const title = uiText('exportBundleTitle')
      dialog.setAttribute('aria-label', title)
      titleText.textContent = title
      closeBtn.setAttribute('aria-label', uiText('closeNamed', { name: title }))
      closeBtn.title = uiText('closeLabel')
      stripOpt.textNode.textContent = uiText('exportBundleStripComments')
      excludeOpt.textNode.textContent = uiText('exportBundleExcludeUnused')
      bblOpt.textNode.textContent = uiText('exportBundleIncludeBbl')
      cancelBtn.textContent = uiText('cancel')
      exportBtnText.textContent = uiText('exportBundleCreateBtn')
    },
    destroy() {
      busy = false
      focusTrap?.destroy()
      focusTrap = null
      backdrop.remove()
    }
  }
}
