import { uiText } from '../i18n/index'
import { mountDialogFocusTrap } from './dialog-trap'
import { createIcon } from './icons'

export interface AskAgentSelectionContext {
  file: string
  startLine: number
  endLine: number
  selectedText: string
  initialPrompt?: string
  venue?: string
}

export interface AskAgentSubmitPayload {
  file: string
  startLine: number
  endLine: number
  selectedText: string
  prompt: string
  targetTerminalId?: string
  agentKind?: string
  venue?: string
}

export interface RunningAgentChoice {
  terminalId: string
  agent: string
  title: string
  state: string
}

export interface AskAgentOptions {
  onSubmit: (payload: AskAgentSubmitPayload) => Promise<void> | void
  listRunningAgents?: () => Promise<RunningAgentChoice[]>
  onClose?: () => void
}

export interface AskAgentController {
  open(context: AskAgentSelectionContext): Promise<void>
  close(): void
  isOpen(): boolean
  refreshLocale?(): void
  destroy(): void
}

const DEFAULT_AGENT_KINDS = ['claude', 'codex', 'gemini', 'opencode'] as const

async function defaultListAgents(): Promise<RunningAgentChoice[]> {
  try {
    if (typeof orca === 'undefined' || !orca.host.has('agents.list')) return []
    const res = await orca.host.call('agents.list')
    const out: RunningAgentChoice[] = []
    for (const a of res.agents ?? []) {
      if (!a.terminalId) continue
      out.push({
        terminalId: a.terminalId,
        agent: a.agent || 'agent',
        title: a.title || a.agent || 'Running agent',
        state: a.state
      })
    }
    return out
  } catch {
    return []
  }
}

export function createAskAgentModal(options: AskAgentOptions): AskAgentController {
  const backdrop = document.createElement('div')
  backdrop.className = 'lt-ask-agent-backdrop'
  backdrop.hidden = true

  const dialog = document.createElement('div')
  dialog.className = 'lt-ask-agent-dialog'
  dialog.setAttribute('role', 'dialog')
  dialog.setAttribute('aria-modal', 'true')
  dialog.setAttribute('aria-label', uiText('askAgentTitle'))

  const header = document.createElement('div')
  header.className = 'lt-drawer-header'
  const titleEl = document.createElement('span')
  titleEl.className = 'lt-drawer-title'
  const titleText = document.createTextNode(uiText('askAgentTitle'))
  titleEl.append(createIcon('agent'), titleText)
  const spacer = document.createElement('span')
  spacer.className = 'lt-spacer'
  const closeBtn = document.createElement('button')
  closeBtn.type = 'button'
  closeBtn.className = 'lt-icon-btn'
  closeBtn.setAttribute('aria-label', uiText('cancel'))
  closeBtn.append(createIcon('close'))
  closeBtn.addEventListener('click', close)
  header.append(titleEl, spacer, closeBtn)

  const body = document.createElement('div')
  body.className = 'lt-ask-agent-body'

  const contextPreview = document.createElement('div')
  contextPreview.className = 'lt-ask-agent-context lt-muted'

  const presetsRow = document.createElement('div')
  presetsRow.className = 'lt-ask-agent-presets'

  const presetKeys = [
    'askAgentPresetTighten',
    'askAgentPresetCheckClaim',
    'askAgentPresetGrammar',
    'askAgentPresetAnonymise'
  ] as const

  const promptInput = document.createElement('textarea')
  promptInput.rows = 3
  promptInput.className = 'lt-textarea'
  promptInput.placeholder = uiText('askAgentPlaceholder')

  const presetChips: Array<{ key: (typeof presetKeys)[number]; chip: HTMLButtonElement }> = []
  for (const key of presetKeys) {
    const chip = document.createElement('button')
    chip.type = 'button'
    chip.className = 'lt-btn lt-btn-sm'
    chip.textContent = uiText(key)
    chip.addEventListener('click', () => {
      promptInput.value = uiText(key)
      promptInput.focus()
    })
    presetsRow.append(chip)
    presetChips.push({ key, chip })
  }

  const targetRow = document.createElement('div')
  targetRow.className = 'lt-ask-agent-target-row'
  const targetSelect = document.createElement('select')
  targetSelect.className = 'lt-select'
  targetSelect.setAttribute('aria-label', 'Target agent')

  const footer = document.createElement('div')
  footer.className = 'lt-composer-btns'
  const cancelBtn = document.createElement('button')
  cancelBtn.type = 'button'
  cancelBtn.className = 'lt-btn lt-btn-sm'
  cancelBtn.textContent = uiText('cancel')
  cancelBtn.addEventListener('click', close)

  const sendBtn = document.createElement('button')
  sendBtn.type = 'button'
  sendBtn.className = 'lt-btn lt-btn-sm lt-primary-btn'
  sendBtn.textContent = uiText('askAgentSend')

  footer.append(cancelBtn, sendBtn)
  body.append(contextPreview, presetsRow, promptInput, targetRow, footer)
  dialog.append(header, body)
  backdrop.append(dialog)

  let openState = false
  let currentContext: AskAgentSelectionContext | null = null
  let submitting = false
  let lastRunning: RunningAgentChoice[] = []
  let focusTrap: ReturnType<typeof mountDialogFocusTrap> | null = null

  function populateTargetSelect(running: RunningAgentChoice[]): void {
    lastRunning = running
    targetSelect.textContent = ''
    for (const r of running) {
      const opt = document.createElement('option')
      opt.value = `term:${r.terminalId}`
      opt.textContent = `${uiText('askAgentSendRunning', { agent: r.title })} (${r.state})`
      targetSelect.append(opt)
    }
    for (const kind of DEFAULT_AGENT_KINDS) {
      const opt = document.createElement('option')
      opt.value = `launch:${kind}`
      opt.textContent = `${uiText('askAgentLaunchNew')}: ${kind}`
      targetSelect.append(opt)
    }
  }
  targetRow.append(targetSelect)

  async function submit(): Promise<void> {
    if (submitting || !currentContext) return
    const prompt = promptInput.value.trim()
    if (!prompt) return
    submitting = true
    sendBtn.disabled = true
    try {
      const val = targetSelect.value
      const targetTerminalId = val.startsWith('term:') ? val.slice(5) : undefined
      const agentKind = val.startsWith('launch:') ? val.slice(7) : undefined
      await options.onSubmit({
        file: currentContext.file,
        startLine: currentContext.startLine,
        endLine: currentContext.endLine,
        selectedText: currentContext.selectedText,
        prompt,
        targetTerminalId,
        agentKind,
        venue: currentContext.venue
      })
      close()
    } finally {
      submitting = false
      sendBtn.disabled = false
    }
  }

  sendBtn.addEventListener('click', () => {
    void submit()
  })

  promptInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
      e.preventDefault()
      e.stopPropagation()
      void submit()
    } else if (e.key === 'Escape') {
      e.preventDefault()
      e.stopPropagation()
      close()
    }
  })

  async function open(context: AskAgentSelectionContext): Promise<void> {
    if (!backdrop.isConnected) {
      document.body.append(backdrop)
    }
    currentContext = context
    openState = true
    backdrop.hidden = false
    promptInput.value = context.initialPrompt ?? ''

    const snippet = context.selectedText.trim().replace(/\s+/g, ' ')
    const shortSnippet = snippet.length > 100 ? `${snippet.slice(0, 100)}…` : snippet
    contextPreview.textContent = shortSnippet
      ? `${context.file}:${context.startLine}–${context.endLine} · “${shortSnippet}”`
      : `${context.file}:${context.startLine}–${context.endLine}`

    populateTargetSelect([])
    focusTrap?.destroy()
    focusTrap = mountDialogFocusTrap(dialog, {
      initialFocus: promptInput,
      onClose: close
    })
    requestAnimationFrame(() => focusTrap?.focusInitial())

    const listFn = options.listRunningAgents ?? defaultListAgents
    const running = await listFn().catch(() => [])
    if (openState) {
      populateTargetSelect(running)
    }
  }

  function close(): void {
    if (!openState) return
    openState = false
    backdrop.hidden = true
    focusTrap?.destroy()
    focusTrap = null
    options.onClose?.()
  }

  backdrop.addEventListener('mousedown', (e) => {
    if (e.target === backdrop) close()
  })

  return {
    open,
    close,
    isOpen: () => openState,
    refreshLocale() {
      const title = uiText('askAgentTitle')
      dialog.setAttribute('aria-label', title)
      titleText.textContent = title
      closeBtn.setAttribute('aria-label', uiText('cancel'))
      promptInput.placeholder = uiText('askAgentPlaceholder')
      for (const { key, chip } of presetChips) {
        chip.textContent = uiText(key)
      }
      cancelBtn.textContent = uiText('cancel')
      sendBtn.textContent = uiText('askAgentSend')
      const prevVal = targetSelect.value
      populateTargetSelect(lastRunning)
      if (prevVal) targetSelect.value = prevVal
    },
    destroy() {
      close()
      backdrop.remove()
    }
  }
}
