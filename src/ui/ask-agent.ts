import { uiText } from '../i18n/index'
import type {
  AgentModelChoice,
  AgentTargetsResult,
  InstalledAgentChoice,
  RunningAgentChoice as ProtocolRunningAgentChoice
} from '../protocol'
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
  targetSessionId?: string
  agentKind?: string
  model?: string
  effort?: string
  venue?: string
}

export interface RunningAgentChoice {
  targetKind?: 'terminal' | 'chat'
  terminalId?: string
  sessionId?: string
  agent: string
  title: string
  state: string
}

export interface AskAgentOptions {
  onSubmit: (payload: AskAgentSubmitPayload) => Promise<void> | void
  loadTargets?: () => Promise<AgentTargetsResult>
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

const DEFAULT_INSTALLED: readonly InstalledAgentChoice[] = [
  { id: 'claude', name: 'Claude', models: [] },
  { id: 'codex', name: 'Codex', models: [] },
  { id: 'gemini', name: 'Gemini', models: [] },
  { id: 'opencode', name: 'OpenCode', models: [] }
]

async function defaultListAgents(): Promise<RunningAgentChoice[]> {
  try {
    if (typeof orca === 'undefined' || !orca.host.has('agents.list')) return []
    const res = await orca.host.call('agents.list')
    const out: RunningAgentChoice[] = []
    for (const a of res.agents ?? []) {
      if (!a.terminalId) continue
      out.push({
        targetKind: 'terminal',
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

function normalizeRunning(raw: readonly RunningAgentChoice[]): ProtocolRunningAgentChoice[] {
  const out: ProtocolRunningAgentChoice[] = []
  for (const r of raw) {
    if (r.targetKind === 'chat' && r.sessionId) {
      out.push({
        targetKind: 'chat',
        sessionId: r.sessionId,
        agent: r.agent || 'agent',
        title: r.title || r.agent || 'Running agent',
        state: r.state || 'ready'
      })
    } else if (r.terminalId) {
      out.push({
        targetKind: 'terminal',
        terminalId: r.terminalId,
        agent: r.agent || 'agent',
        title: r.title || r.agent || 'Running agent',
        state: r.state || 'ready'
      })
    }
  }
  return out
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

  const hostBadge = document.createElement('span')
  hostBadge.className = 'lt-ask-agent-host-badge'
  hostBadge.hidden = true

  const spacer = document.createElement('span')
  spacer.className = 'lt-spacer'
  const closeBtn = document.createElement('button')
  closeBtn.type = 'button'
  closeBtn.className = 'lt-icon-btn'
  closeBtn.setAttribute('aria-label', uiText('cancel'))
  closeBtn.append(createIcon('close'))
  closeBtn.addEventListener('click', close)
  header.append(titleEl, hostBadge, spacer, closeBtn)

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
      syncSendBtnState()
      promptInput.focus()
    })
    presetsRow.append(chip)
    presetChips.push({ key, chip })
  }

  const targetRow = document.createElement('div')
  targetRow.className = 'lt-ask-agent-target-row'
  const targetSelect = document.createElement('select')
  targetSelect.className = 'lt-select lt-ask-agent-target-select'
  targetSelect.setAttribute('aria-label', 'Target agent')
  targetRow.append(targetSelect)

  const modelRow = document.createElement('div')
  modelRow.className = 'lt-ask-agent-model-row'
  modelRow.hidden = true

  const modelField = document.createElement('label')
  modelField.className = 'lt-ask-agent-field'
  const modelLabel = document.createElement('span')
  modelLabel.className = 'lt-ask-agent-field-label'
  modelLabel.textContent = uiText('askAgentModelLabel')
  const modelSelect = document.createElement('select')
  modelSelect.className = 'lt-select'
  modelSelect.setAttribute('aria-label', uiText('askAgentModelLabel'))
  modelField.append(modelLabel, modelSelect)

  const effortField = document.createElement('label')
  effortField.className = 'lt-ask-agent-field'
  const effortLabel = document.createElement('span')
  effortLabel.className = 'lt-ask-agent-field-label'
  effortLabel.textContent = uiText('askAgentEffortLabel')
  const effortSelect = document.createElement('select')
  effortSelect.className = 'lt-select'
  effortSelect.setAttribute('aria-label', uiText('askAgentEffortLabel'))
  effortField.append(effortLabel, effortSelect)

  modelRow.append(modelField, effortField)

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
  sendBtn.disabled = true

  footer.append(cancelBtn, sendBtn)
  body.append(contextPreview, presetsRow, promptInput, targetRow, modelRow, footer)
  dialog.append(header, body)
  backdrop.append(dialog)

  let openState = false
  let currentContext: AskAgentSelectionContext | null = null
  let submitting = false
  let lastTargets: AgentTargetsResult = {
    isRemoteEnvironment: false,
    running: [],
    installed: [...DEFAULT_INSTALLED]
  }
  let openSeq = 0
  let focusTrap: ReturnType<typeof mountDialogFocusTrap> | null = null
  const rememberedByHost = new Map<string, { targetValue?: string; model?: string; effort?: string }>()

  function syncSendBtnState(): void {
    sendBtn.disabled = submitting || !openState || !currentContext || promptInput.value.trim().length === 0
  }

  promptInput.addEventListener('input', syncSendBtnState)

  function hostBucket(): string {
    return lastTargets.hostLabel ? `remote:${lastTargets.hostLabel}` : 'local'
  }

  function selectedLaunchAgent(): InstalledAgentChoice | null {
    const val = targetSelect.value
    if (!val.startsWith('launch:')) return null
    const id = val.slice(7)
    return lastTargets.installed.find((a) => a.id === id) ?? null
  }

  function effectiveModelFor(agent: InstalledAgentChoice | null): AgentModelChoice | null {
    if (!agent || agent.models.length === 0) return null
    const chosenId = modelSelect.value
    if (chosenId) {
      return agent.models.find((m) => m.id === chosenId) ?? null
    }
    return agent.models.find((m) => m.isDefault) ?? agent.models[0] ?? null
  }

  function syncEffortSelect(preferredEffort?: string): void {
    const agent = selectedLaunchAgent()
    const model = effectiveModelFor(agent)
    const efforts = model?.efforts ?? []
    const prev = preferredEffort ?? effortSelect.value
    effortSelect.textContent = ''
    if (!model || efforts.length === 0) {
      effortField.hidden = true
      effortSelect.disabled = true
      return
    }
    effortField.hidden = false
    effortSelect.disabled = false
    const defOpt = document.createElement('option')
    defOpt.value = ''
    const defaultEf = model.defaultEffort
      ? efforts.find((e) => e.value === model.defaultEffort)
      : undefined
    defOpt.textContent = defaultEf
      ? `${uiText('askAgentDefaultOption')} (${defaultEf.label})`
      : uiText('askAgentDefaultOption')
    effortSelect.append(defOpt)

    for (const ef of efforts) {
      const opt = document.createElement('option')
      opt.value = ef.value
      opt.textContent = ef.label
      effortSelect.append(opt)
    }

    if (prev && efforts.some((e) => e.value === prev)) {
      effortSelect.value = prev
    } else {
      effortSelect.value = ''
    }
  }

  function syncModelAndEffortSelects(preferred?: { model?: string; effort?: string }): void {
    const agent = selectedLaunchAgent()
    const models = agent?.models ?? []
    if (!agent || models.length === 0) {
      modelRow.hidden = true
      modelSelect.textContent = ''
      effortSelect.textContent = ''
      return
    }
    const prevModel = preferred?.model ?? modelSelect.value
    modelRow.hidden = false
    modelSelect.textContent = ''

    const defaultModel = models.find((m) => m.isDefault) ?? null
    const defOpt = document.createElement('option')
    defOpt.value = ''
    defOpt.textContent = defaultModel
      ? `${uiText('askAgentDefaultOption')} (${defaultModel.label})`
      : uiText('askAgentDefaultOption')
    modelSelect.append(defOpt)

    for (const m of models) {
      const opt = document.createElement('option')
      opt.value = m.id
      opt.textContent = m.label
      modelSelect.append(opt)
    }

    if (prevModel && models.some((m) => m.id === prevModel)) {
      modelSelect.value = prevModel
    } else {
      modelSelect.value = ''
    }
    syncEffortSelect(preferred?.effort)
  }

  function renderTargets(targets: AgentTargetsResult, opts: { preserveSelection?: boolean } = {}): void {
    lastTargets = {
      ...targets,
      installed: targets.installed.length > 0 ? targets.installed : [...DEFAULT_INSTALLED]
    }
    const prevValue = opts.preserveSelection ? targetSelect.value : ''
    const prevModel = opts.preserveSelection ? modelSelect.value : ''
    const prevEffort = opts.preserveSelection ? effortSelect.value : ''

    if (lastTargets.hostLabel) {
      hostBadge.textContent = lastTargets.hostLabel
      hostBadge.title = uiText('askAgentHostTooltip', { host: lastTargets.hostLabel })
      hostBadge.hidden = false
    } else {
      hostBadge.textContent = ''
      hostBadge.hidden = true
    }

    targetSelect.textContent = ''
    const validValues = new Set<string>()
    for (const r of lastTargets.running) {
      const opt = document.createElement('option')
      if (r.targetKind === 'chat' && r.sessionId) {
        opt.value = `chat:${r.sessionId}`
        opt.textContent = `${uiText('askAgentSendRunning', { agent: r.title })} (${uiText('askAgentChatTag')} · ${r.state})`
      } else if (r.terminalId) {
        opt.value = `term:${r.terminalId}`
        opt.textContent = `${uiText('askAgentSendRunning', { agent: r.title })} (${r.state})`
      } else {
        continue
      }
      validValues.add(opt.value)
      targetSelect.append(opt)
    }

    for (const inst of lastTargets.installed) {
      const opt = document.createElement('option')
      opt.value = `launch:${inst.id}`
      opt.textContent = `${uiText('askAgentLaunchNew')}: ${inst.name}`
      validValues.add(opt.value)
      targetSelect.append(opt)
    }

    const remembered = rememberedByHost.get(hostBucket())
    if (prevValue && validValues.has(prevValue)) {
      targetSelect.value = prevValue
      syncModelAndEffortSelects({ model: prevModel, effort: prevEffort })
      return
    }
    if (remembered?.targetValue && validValues.has(remembered.targetValue)) {
      targetSelect.value = remembered.targetValue
      syncModelAndEffortSelects({ model: remembered.model, effort: remembered.effort })
      return
    }

    if (lastTargets.running.length > 0) {
      const first = lastTargets.running[0]
      targetSelect.value =
        first.targetKind === 'chat' && first.sessionId
          ? `chat:${first.sessionId}`
          : `term:${first.terminalId}`
    } else {
      const preferred =
        lastTargets.installed.find((a) => a.isDefault) ??
        lastTargets.installed.find((a) => a.id === 'claude') ??
        lastTargets.installed[0]
      if (preferred) targetSelect.value = `launch:${preferred.id}`
    }
    syncModelAndEffortSelects()
  }

  targetSelect.addEventListener('change', () => {
    syncModelAndEffortSelects()
  })

  modelSelect.addEventListener('change', () => {
    syncEffortSelect()
  })

  async function submit(): Promise<void> {
    if (submitting || !currentContext) return
    const prompt = promptInput.value.trim()
    if (!prompt) return
    submitting = true
    sendBtn.disabled = true
    try {
      const val = targetSelect.value
      let targetTerminalId: string | undefined
      let targetSessionId: string | undefined
      let agentKind: string | undefined
      let model: string | undefined
      let effort: string | undefined

      if (val.startsWith('chat:')) {
        targetSessionId = val.slice(5)
        agentKind = lastTargets.running.find((r) => r.targetKind === 'chat' && r.sessionId === targetSessionId)?.agent
      } else if (val.startsWith('term:')) {
        targetTerminalId = val.slice(5)
        agentKind = lastTargets.running.find((r) => r.targetKind === 'terminal' && r.terminalId === targetTerminalId)?.agent
      } else if (val.startsWith('launch:')) {
        agentKind = val.slice(7)
        const chosenModel = modelSelect.value || undefined
        const chosenEffort = !effortField.hidden && effortSelect.value ? effortSelect.value : undefined
        // Orca CLI requires --model whenever --effort is passed; resolve the agent's default model if needed.
        if (chosenEffort && !chosenModel) {
          const fallbackModel = effectiveModelFor(selectedLaunchAgent())
          model = fallbackModel?.id
          effort = model ? chosenEffort : undefined
        } else {
          model = chosenModel
          effort = model ? chosenEffort : undefined
        }
        rememberedByHost.set(hostBucket(), {
          targetValue: val,
          model: modelSelect.value || undefined,
          effort: effortSelect.value || undefined
        })
      }

      await options.onSubmit({
        file: currentContext.file,
        startLine: currentContext.startLine,
        endLine: currentContext.endLine,
        selectedText: currentContext.selectedText,
        prompt,
        targetTerminalId,
        targetSessionId,
        agentKind,
        model,
        effort,
        venue: currentContext.venue
      })
      close()
    } finally {
      submitting = false
      syncSendBtnState()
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
    const seq = ++openSeq
    currentContext = context
    openState = true
    backdrop.hidden = false
    promptInput.value = context.initialPrompt ?? ''
    syncSendBtnState()

    const snippet = context.selectedText.trim().replace(/\s+/g, ' ')
    const shortSnippet = snippet.length > 100 ? `${snippet.slice(0, 100)}…` : snippet
    contextPreview.textContent = shortSnippet
      ? `${context.file}:${context.startLine}–${context.endLine} · “${shortSnippet}”`
      : `${context.file}:${context.startLine}–${context.endLine}`

    renderTargets({ isRemoteEnvironment: false, running: [], installed: [...DEFAULT_INSTALLED] })
    focusTrap?.destroy()
    focusTrap = mountDialogFocusTrap(dialog, {
      initialFocus: promptInput,
      onClose: close
    })
    requestAnimationFrame(() => focusTrap?.focusInitial())

    let nextTargets: AgentTargetsResult | null = null
    if (options.loadTargets) {
      nextTargets = await options.loadTargets().catch(() => null)
    }
    if (!nextTargets) {
      const listFn = options.listRunningAgents ?? defaultListAgents
      const running = await listFn().catch(() => [])
      nextTargets = {
        isRemoteEnvironment: false,
        running: normalizeRunning(running),
        installed: [...DEFAULT_INSTALLED]
      }
    }
    if (openState && seq === openSeq) {
      renderTargets(nextTargets)
    }
  }

  function close(): void {
    if (!openState) return
    openState = false
    syncSendBtnState()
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
      modelLabel.textContent = uiText('askAgentModelLabel')
      modelSelect.setAttribute('aria-label', uiText('askAgentModelLabel'))
      effortLabel.textContent = uiText('askAgentEffortLabel')
      effortSelect.setAttribute('aria-label', uiText('askAgentEffortLabel'))
      for (const { key, chip } of presetChips) {
        chip.textContent = uiText(key)
      }
      cancelBtn.textContent = uiText('cancel')
      sendBtn.textContent = uiText('askAgentSend')
      renderTargets(lastTargets, { preserveSelection: true })
    },
    destroy() {
      close()
      backdrop.remove()
    }
  }
}
