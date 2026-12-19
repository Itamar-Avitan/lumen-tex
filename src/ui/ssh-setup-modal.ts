// Actionable Remote SSH Compilation Setup modal for Lumen TeX.
import { copyTextToClipboard } from '../clipboard'
import { uiText } from '../i18n/index'
import { mountDialogFocusTrap } from './dialog-trap'
import { createIcon } from './icons'

export const SSH_TOOL_CHECK_COMMAND = 'which pdflatex xelatex python3'

export interface SshSetupState {
  remoteCompileEnabled: boolean
  isRemoteWorkspace?: boolean
  hostLabel?: string | null
  remoteHostMap?: string | Record<string, unknown> | null
  toolsFound?: boolean
  distribution?: string
  engines?: string[]
  message?: string | null
}

export interface SshSetupModalOptions {
  onEnableRemoteCompile: () => Promise<boolean | void> | boolean | void
  onRecheckTools: () => Promise<Partial<SshSetupState> | void> | Partial<SshSetupState> | void
  onClose?: () => void
}

export interface SshSetupModalController {
  open(state?: SshSetupState): void
  update(state: Partial<SshSetupState>): void
  close(): void
  isOpen(): boolean
  refreshLocale(): void
  destroy(): void
}

function formatHostMapEntries(raw: string | Record<string, unknown> | null | undefined): string[] {
  if (!raw) return []
  let obj: Record<string, unknown> | null = null
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (!trimmed || trimmed === '{}') return []
    try {
      const parsed = JSON.parse(trimmed)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        obj = parsed as Record<string, unknown>
      }
    } catch {
      return [trimmed]
    }
  } else if (typeof raw === 'object' && !Array.isArray(raw)) {
    obj = raw
  }
  if (!obj) return []
  return Object.entries(obj).map(([k, v]) => `${k} → ${typeof v === 'string' ? v : JSON.stringify(v)}`)
}

export function createSshSetupModal(options: SshSetupModalOptions): SshSetupModalController {
  const backdrop = document.createElement('div')
  backdrop.className = 'lt-wizard-backdrop lt-modal-backdrop'
  backdrop.hidden = true

  const dialog = document.createElement('div')
  dialog.className = 'lt-wizard-dialog lt-ssh-modal'
  dialog.setAttribute('role', 'dialog')
  dialog.setAttribute('aria-modal', 'true')
  dialog.setAttribute('aria-label', uiText('sshSetupTitle'))

  const header = document.createElement('div')
  header.className = 'lt-drawer-header'
  const titleEl = document.createElement('span')
  titleEl.className = 'lt-drawer-title'
  const titleText = document.createTextNode(uiText('sshSetupTitle'))
  titleEl.append(createIcon('wrench'), titleText)
  const spacer = document.createElement('span')
  spacer.className = 'lt-spacer'
  const closeBtn = document.createElement('button')
  closeBtn.type = 'button'
  closeBtn.className = 'lt-icon-btn'
  closeBtn.setAttribute('aria-label', uiText('closeNamed', { name: uiText('sshSetupTitle') }))
  closeBtn.title = uiText('closeLabel')
  closeBtn.append(createIcon('close'))
  header.append(titleEl, spacer, closeBtn)

  const body = document.createElement('div')
  body.className = 'lt-wizard-body lt-ssh-body'

  const statusLine = document.createElement('div')
  statusLine.className = 'lt-inline-status'
  statusLine.hidden = true

  const footer = document.createElement('div')
  footer.className = 'lt-merge-footer'
  const closeFooterBtn = document.createElement('button')
  closeFooterBtn.type = 'button'
  closeFooterBtn.className = 'lt-btn lt-btn-sm'
  closeFooterBtn.textContent = uiText('closeLabel')

  const recheckBtn = document.createElement('button')
  recheckBtn.type = 'button'
  recheckBtn.className = 'lt-btn lt-btn-sm lt-primary-btn lt-ssh-recheck-btn'
  recheckBtn.append(createIcon('refresh'), document.createTextNode(uiText('sshSetupRecheckBtn')))

  footer.append(closeFooterBtn, recheckBtn)
  dialog.append(header, body, statusLine, footer)
  backdrop.append(dialog)

  let openState = false
  let busy = false
  let state: SshSetupState = { remoteCompileEnabled: false }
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

  function makeStep(num: number, heading: string, done?: boolean): HTMLDivElement {
    const step = document.createElement('div')
    step.className = 'lt-wizard-step'
    const hdr = document.createElement('div')
    hdr.className = 'lt-wizard-step-head'
    const badge = document.createElement('span')
    badge.className = done ? 'lt-badge lt-badge-ok' : 'lt-badge'
    badge.textContent = done ? `✓ ${num}` : String(num)
    const label = document.createElement('span')
    label.className = 'lt-wizard-step-title'
    label.textContent = heading
    hdr.append(badge, label)
    step.append(hdr)
    return step
  }

  function render(): void {
    body.replaceChildren()

    const intro = document.createElement('p')
    intro.className = 'lt-ssh-intro lt-muted'
    intro.textContent = uiText('sshSetupIntro')
    body.append(intro)

    // Step 1: Orca SSH / paired workspace & remoteHostMap status
    const step1Done = Boolean(state.isRemoteWorkspace || state.hostLabel)
    const step1 = makeStep(1, uiText('sshSetupStep1'), step1Done)

    const hostSummary = document.createElement('div')
    hostSummary.className = 'lt-ssh-host-summary lt-muted'
    const hostParts: string[] = []
    if (state.hostLabel) {
      hostParts.push(uiText('remoteHostBadge', { host: state.hostLabel }))
    } else if (state.isRemoteWorkspace) {
      hostParts.push(uiText('remoteSshLabel'))
    } else {
      hostParts.push(uiText('localHostBadge'))
    }
    const mappedHosts = formatHostMapEntries(state.remoteHostMap)
    if (mappedHosts.length > 0) {
      hostParts.push(`remoteHostMap: ${mappedHosts.join(', ')}`)
    } else {
      hostParts.push('remoteHostMap: {}')
    }
    hostSummary.textContent = hostParts.join(' · ')
    step1.append(hostSummary)
    body.append(step1)

    // Step 2: remoteCompile setting toggle/enable
    const toggleLabel = state.remoteCompileEnabled ? uiText('toggleOn') : uiText('toggleOff')
    const step2 = makeStep(2, uiText('sshSetupStep2', { state: toggleLabel }), state.remoteCompileEnabled)
    const enableBtn = document.createElement('button')
    enableBtn.type = 'button'
    enableBtn.className = state.remoteCompileEnabled
      ? 'lt-btn lt-btn-sm lt-ssh-enable-btn'
      : 'lt-btn lt-btn-sm lt-primary-btn lt-ssh-enable-btn'
    enableBtn.textContent = uiText('sshSetupEnableBtn')
    enableBtn.disabled = busy
    enableBtn.addEventListener('click', () => void runEnableRemoteCompile())
    step2.append(enableBtn)
    body.append(step2)

    // Step 3: Copyable SSH check command + detected tools summary
    const step3 = makeStep(3, uiText('sshSetupStep3'), Boolean(state.toolsFound))
    const cmdRow = document.createElement('div')
    cmdRow.className = 'lt-wizard-cmd-row lt-ssh-cmd-row'
    const cmdCode = document.createElement('code')
    cmdCode.className = 'lt-wizard-cmd'
    cmdCode.textContent = SSH_TOOL_CHECK_COMMAND

    const copyBtn = document.createElement('button')
    copyBtn.type = 'button'
    copyBtn.className = 'lt-btn lt-btn-sm lt-ssh-copy-btn'
    copyBtn.append(createIcon('copy'), document.createTextNode(uiText('sshSetupCopyTestCmd')))
    copyBtn.addEventListener('click', () => {
      void copyTextToClipboard(SSH_TOOL_CHECK_COMMAND).then((copied) => {
        setStatus(copied ? uiText('copiedCommandToast') : uiText('copyFailed'), copied ? 'ready' : 'failed')
      })
    })
    cmdRow.append(cmdCode, copyBtn)
    step3.append(cmdRow)

    if (state.engines?.length || state.distribution || state.message) {
      const toolsInfo = document.createElement('div')
      toolsInfo.className = 'lt-ssh-tools-info lt-muted'
      const parts: string[] = []
      if (state.distribution) parts.push(state.distribution)
      if (state.engines && state.engines.length > 0) parts.push(state.engines.join(', '))
      if (state.message) parts.push(state.message)
      toolsInfo.textContent = parts.join(' · ')
      step3.append(toolsInfo)
    }

    body.append(step3)
  }

  async function runEnableRemoteCompile(): Promise<void> {
    if (busy) return
    busy = true
    recheckBtn.disabled = true
    render()
    try {
      const res = await options.onEnableRemoteCompile()
      state = { ...state, remoteCompileEnabled: typeof res === 'boolean' ? res : true }
      setStatus(
        uiText('sshSetupStep2', { state: state.remoteCompileEnabled ? uiText('toggleOn') : uiText('toggleOff') }),
        'ready'
      )
    } catch (err) {
      setStatus(err instanceof Error ? err.message : String(err), 'failed')
    } finally {
      busy = false
      recheckBtn.disabled = false
      render()
    }
  }

  async function runRecheck(): Promise<void> {
    if (busy) return
    busy = true
    recheckBtn.disabled = true
    setStatus(uiText('compiling'), 'running')
    render()
    try {
      const next = await options.onRecheckTools()
      if (next && typeof next === 'object') {
        state = { ...state, ...next }
      }
      if (state.toolsFound) {
        const label = state.engines?.length ? state.engines.join(', ') : state.distribution || uiText('buildOk')
        setStatus(uiText('welcomeDetectedEngine', { engine: label }), 'ready')
      } else {
        setStatus(state.message || null, state.message ? 'idle' : 'idle')
      }
    } catch (err) {
      setStatus(err instanceof Error ? err.message : String(err), 'failed')
    } finally {
      busy = false
      recheckBtn.disabled = false
      render()
    }
  }

  function close(): void {
    if (!openState || busy) return
    openState = false
    backdrop.hidden = true
    focusTrap?.destroy()
    focusTrap = null
    options.onClose?.()
  }

  closeBtn.addEventListener('click', close)
  closeFooterBtn.addEventListener('click', close)
  recheckBtn.addEventListener('click', () => void runRecheck())
  backdrop.addEventListener('mousedown', (e) => {
    if (e.target === backdrop) close()
  })

  function refreshLocale(): void {
    const title = uiText('sshSetupTitle')
    dialog.setAttribute('aria-label', title)
    titleText.textContent = title
    closeBtn.setAttribute('aria-label', uiText('closeNamed', { name: title }))
    closeBtn.title = uiText('closeLabel')
    closeFooterBtn.textContent = uiText('closeLabel')
    recheckBtn.replaceChildren(createIcon('refresh'), document.createTextNode(uiText('sshSetupRecheckBtn')))
    render()
  }

  function open(initialState?: SshSetupState): void {
    if (!backdrop.isConnected) document.body.append(backdrop)
    if (initialState) state = { ...initialState }
    openState = true
    busy = false
    setStatus(null)
    render()
    backdrop.hidden = false
    focusTrap?.destroy()
    focusTrap = mountDialogFocusTrap(dialog, {
      initialFocus: closeBtn,
      onClose: close
    })
    requestAnimationFrame(() => focusTrap?.focusInitial())
  }

  return {
    open,
    update(patch) {
      state = { ...state, ...patch }
      if (openState) render()
    },
    close,
    isOpen: () => openState,
    refreshLocale,
    destroy() {
      busy = false
      focusTrap?.destroy()
      focusTrap = null
      backdrop.remove()
    }
  }
}
