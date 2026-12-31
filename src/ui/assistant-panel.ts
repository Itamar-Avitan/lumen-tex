// Chat mode: the terminal-style Assistant panel along the bottom. Model and document text is only
// ever set with textContent. Chat never edits a file on its own; Apply and Insert are clicks.
import { isolateHistory } from '@codemirror/commands'
import type { EditorView } from '@codemirror/view'
import {
  buildPrompt,
  locateTarget,
  headingLines,
  MAX_BLOCK_CHARS,
  MENTIONS,
  parseReply,
  sectionRange,
  takeMentions,
  type ContextBlock,
  type Mention,
  type ReplaceKind,
  type ReplaceTarget
} from '../chat/prompt'
import { copyTextToClipboard } from '../clipboard'
import { uiText, type UiKey } from '../i18n/index'
import type { ChatAgentChoice, Issue, OutlineEntry } from '../protocol'
import { formatShortcut, isMacPlatform } from '../shortcuts'

const MIN_HEIGHT = 140
const DEFAULT_HEIGHT = 280
const STORE_PREFIX = 'lumen-tex:chat:'
/** Saved history stays under Orca's 64 KiB request cap. */
const MAX_STORED_BYTES = 48 * 1024

export interface AssistantDeps {
  getView(): EditorView
  getActiveRel(): string
  getSessionId(): string
  getIssues(): readonly Issue[]
  isQuiet(): boolean
  getBibRels(): readonly string[]
  readFile(rel: string): Promise<string>
  getOutline(): readonly OutlineEntry[]
  upload(text: string): Promise<{ text?: string; textId?: string }>
  onLayoutChange(state: { open: boolean; height: number }): void
  showToast(message: string, variant?: 'info' | 'success' | 'error'): void
}

interface Targets {
  selection?: ReplaceTarget
  section?: ReplaceTarget
}

interface Message {
  role: 'user' | 'assistant'
  text: string
  chips?: string[]
  label?: string
  targets?: Targets
  error?: { code: string; message: string; name: string; agent: string }
  tokens?: { input: number; output: number }
}

interface Choice {
  agent: string
  model: string
  effort: string
}

type ChipKind = ContextBlock['kind']

interface Chip {
  kind: ChipKind
  label: string
  build(): Promise<ContextBlock | null>
  target?: ReplaceTarget
}

export interface AssistantPanel {
  element: HTMLElement
  toggle(): void
  isOpen(): boolean
  setProject(projectKey: string, layout: { open?: boolean; height?: number }): Promise<void>
  refreshContext(): void
  refreshLocale(): void
  destroy(): void
}

const ERROR_KEYS: Record<string, UiKey> = {
  missing: 'chatErrMissing',
  signed_out: 'chatErrSignedOut',
  timeout: 'chatErrTimeout',
  too_large: 'chatErrTooLarge',
  unsafe: 'chatErrUnsafe',
  stopped: 'chatErrStopped',
  failed: 'chatErrFailed'
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className = '', text = ''): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag)
  if (className) node.className = className
  if (text) node.textContent = text
  return node
}

function button(className: string, text: string, onClick: () => void): HTMLButtonElement {
  const b = el('button', className, text)
  b.type = 'button'
  b.addEventListener('click', onClick)
  return b
}

export function createAssistantPanel(deps: AssistantDeps): AssistantPanel {
  let open = false
  let height = DEFAULT_HEIGHT
  let projectKey = ''
  let messages: Message[] = []
  let choice: Choice = { agent: 'claude', model: '', effort: '' }
  let agents: ChatAgentChoice[] | null = null
  let agentsLoading: Promise<void> | null = null
  let busy = false
  let ready = false
  let runId = ''
  let cancelled = false
  let generation = 0
  let destroyed = false
  const added = new Set<ChipKind>()
  const dismissed = new Set<ChipKind>()
  let refreshTimer: number | null = null
  let chipsAt = ''

  const root = el('section', 'lt-assistant')
  const resizer = el('div', 'lt-assistant-resize')
  resizer.tabIndex = 0
  resizer.setAttribute('role', 'separator')
  resizer.setAttribute('aria-orientation', 'horizontal')
  const header = el('div', 'lt-assistant-header')
  const title = el('span', 'lt-assistant-title')
  const modelSelect = el('select', 'lt-select lt-assistant-model')
  const effortSelect = el('select', 'lt-select lt-assistant-effort')
  const clearBtn = button('lt-btn lt-btn-sm', '', () => {
    stop()
    generation += 1
    messages = []
    persist()
    renderLog()
  })
  const collapseBtn = button('lt-btn lt-btn-sm lt-assistant-collapse', '▾', () => setOpen(false))
  header.append(title, modelSelect, effortSelect, el('span', 'lt-assistant-spacer'), clearBtn, collapseBtn)
  const log = el('div', 'lt-assistant-log')
  log.setAttribute('role', 'log')
  log.tabIndex = 0
  const chipsRow = el('div', 'lt-assistant-chips')
  const menu = el('div', 'lt-assistant-mentions')
  menu.hidden = true
  const inputRow = el('div', 'lt-assistant-input')
  const prompt = el('span', 'lt-assistant-prompt', '›')
  prompt.setAttribute('aria-hidden', 'true')
  const input = el('textarea')
  input.rows = 1
  const sendBtn = button('lt-btn lt-btn-sm lt-assistant-send', '', () => (busy ? stop() : void send()))
  const expandBtn = button('lt-btn lt-btn-sm lt-assistant-expand', '▴', () => {
    setOpen(true)
    input.focus()
  })
  inputRow.append(prompt, input, sendBtn, expandBtn)
  root.append(resizer, header, log, chipsRow, menu, inputRow)
  sendBtn.disabled = true

  // ---------------------------------------------------------------- layout

  const maxHeight = () => Math.max(MIN_HEIGHT, Math.round(window.innerHeight * 0.7))

  function applyLayout(): void {
    const h = Math.min(maxHeight(), Math.max(MIN_HEIGHT, height))
    root.classList.toggle('is-open', open)
    root.style.height = open ? `${h}px` : ''
    resizer.setAttribute('aria-valuemin', String(MIN_HEIGHT))
    resizer.setAttribute('aria-valuemax', String(maxHeight()))
    resizer.setAttribute('aria-valuenow', String(h))
  }

  function saveLayout(): void {
    deps.onLayoutChange({ open, height })
  }

  function setOpen(next: boolean, save = true): void {
    const had = root.contains(document.activeElement)
    open = next
    applyLayout()
    if (open) {
      void loadAgents()
      renderChips()
      log.scrollTop = log.scrollHeight
    } else {
      menu.hidden = true
      if (had) deps.getView().focus()
    }
    if (save) saveLayout()
  }

  resizer.addEventListener('pointerdown', (e) => {
    e.preventDefault()
    const startY = e.clientY
    const startHeight = root.getBoundingClientRect().height
    const move = (m: PointerEvent) => {
      height = Math.min(maxHeight(), Math.max(MIN_HEIGHT, Math.round(startHeight + startY - m.clientY)))
      applyLayout()
    }
    const up = () => {
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', up)
      saveLayout()
    }
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', up)
  })
  resizer.addEventListener('keydown', (e) => {
    const step = e.key === 'ArrowUp' ? 24 : e.key === 'ArrowDown' ? -24 : 0
    if (!step) return
    e.preventDefault()
    height = Math.min(maxHeight(), Math.max(MIN_HEIGHT, height + step))
    applyLayout()
    saveLayout()
  })
  window.addEventListener('resize', applyLayout)

  // ---------------------------------------------------------------- agents & models

  const agentOf = (id: string) => agents?.find((a) => a.id === id)
  const modelOf = () => agentOf(choice.agent)?.models.find((m) => m.id === choice.model)

  function loadAgents(): Promise<void> {
    if (agents) return Promise.resolve()
    agentsLoading ??= orca.plugin
      .request('chat.agents', {}, { timeoutMs: 45_000 })
      .then((res) => {
        agents = res.agents
        settleChoice()
        renderPickers()
      })
      .catch((err) => deps.showToast(err instanceof Error ? err.message : String(err), 'error'))
      .finally(() => {
        agentsLoading = null
      })
    return agentsLoading
  }

  /** Keeps the saved choice when it is still listed, else the first installed agent's default model. */
  function settleChoice(): void {
    if (!agents) return
    let agent = agentOf(choice.agent)
    if (!agent?.available) agent = agents.find((a) => a.available) ?? agent ?? agents[0]
    if (!agent) return
    const model = agent.models.find((m) => m.id === choice.model) ?? agent.models.find((m) => m.isDefault) ?? agent.models[0]
    const effort = model?.efforts.some((e) => e.value === choice.effort) && agent.id === choice.agent ? choice.effort : ''
    choice = { agent: agent.id, model: model?.id ?? '', effort }
  }

  function renderPickers(): void {
    modelSelect.replaceChildren()
    for (const agent of agents ?? []) {
      const group = el('optgroup')
      group.label = agent.available ? agent.name : uiText('chatNotInstalled', { name: agent.name })
      for (const m of agent.models.length ? agent.models : [{ id: '', label: uiText('chatDefault') }]) {
        const option = el('option', '', `${agent.name} · ${m.label}`)
        option.value = `${agent.id}|${m.id}`
        option.disabled = !agent.available
        group.append(option)
      }
      modelSelect.append(group)
    }
    modelSelect.value = `${choice.agent}|${choice.model}`
    effortSelect.replaceChildren()
    const efforts = [{ value: '', label: uiText('chatDefault') }, ...(modelOf()?.efforts ?? [])]
    for (const e of efforts) {
      const option = el('option', '', `${uiText('chatEffort')}: ${e.label}`)
      option.value = e.value
      effortSelect.append(option)
    }
    effortSelect.value = choice.effort
  }

  modelSelect.addEventListener('change', () => {
    const at = modelSelect.value.indexOf('|')
    choice = { agent: modelSelect.value.slice(0, at), model: modelSelect.value.slice(at + 1), effort: '' }
    renderPickers()
    persist()
  })
  effortSelect.addEventListener('change', () => {
    choice = { ...choice, effort: effortSelect.value }
    persist()
  })

  // ---------------------------------------------------------------- context chips

  function chips(): Chip[] {
    const view = deps.getView()
    const doc = view.state.doc
    const rel = deps.getActiveRel()
    const range = view.state.selection.main
    const out: Chip[] = []
    const lines = (from: number, to: number) => ({ from: doc.lineAt(from).number, to: doc.lineAt(to).number })
    let targetText = ''
    // A new selection or place brings back a dismissed Selection / Section chip.
    const at = `${rel}:${range.from}:${range.to}`
    if (at !== chipsAt) {
      chipsAt = at
      dismissed.delete('selection')
      dismissed.delete('section')
    }
    const addText = (kind: ReplaceKind, from: number, to: number, label: string) => {
      const text = doc.sliceString(from, to)
      const l = lines(from, to)
      if (!dismissed.has(kind)) targetText += text
      out.push({
        kind,
        label,
        target: { rel, from, text },
        build: async () => ({ kind, file: rel, lines: `${l.from}-${l.to}`, text })
      })
    }
    if (!range.empty) {
      const l = lines(range.from, range.to)
      addText('selection', range.from, range.to, uiText('chatSelection', { from: l.from, to: l.to }))
    }
    if (range.empty || added.has('section')) {
      const section = sectionRange(doc.toString(), range.head)
      if (section) addText('section', section.from, section.to, uiText('chatSection', { title: section.title }))
    }
    const all = deps.getIssues().filter((i) => i.severity !== 'badbox')
    const issues = added.has('errors') ? all : deps.isQuiet() ? [] : all.filter((i) => i.severity === 'error')
    if (issues.length) {
      const text = issues
        .slice(0, 30)
        .map((i) => `${i.severity}: ${i.file ?? '?'}:${i.line ?? '?'} ${i.message}`)
        .join('\n')
      out.push({
        kind: 'errors',
        label: uiText('chatErrors', { count: issues.length }),
        build: async () => ({ kind: 'errors', text })
      })
    }
    const bibs = deps.getBibRels()
    if (bibs.length && (added.has('bib') || /\\\w*cite\w*\s*[[{]/.test(targetText))) {
      out.push({
        kind: 'bib',
        label: bibs.map((b) => b.slice(b.lastIndexOf('/') + 1)).join(', '),
        build: async () => ({
          kind: 'bib',
          file: bibs.join(' '),
          text: (await Promise.all(bibs.map((b) => deps.readFile(b)))).join('\n')
        })
      })
    }
    if (added.has('file')) {
      out.push({
        kind: 'file',
        label: uiText('chatFile', { file: rel }),
        build: async () => ({ kind: 'file', file: rel, text: doc.toString() })
      })
    }
    if (added.has('outline')) {
      // Project metadata covers every file; until it arrives, the open file's headings stand in.
      const project = deps.getOutline().map((o) => `${'  '.repeat(Math.max(0, o.level - 1))}${o.title} (${o.file}:${o.line})`)
      const text = (project.length ? project : headingLines(doc.toString())).join('\n')
      if (text) out.push({ kind: 'outline', label: uiText('chatOutline'), build: async () => ({ kind: 'outline', text }) })
    }
    return out.filter((c) => !dismissed.has(c.kind))
  }

  function renderChips(): void {
    if (!open) return
    chipsRow.replaceChildren()
    for (const chip of chips()) {
      const node = el('span', 'lt-assistant-chip')
      node.dataset.kind = chip.kind
      const remove = button('', '×', () => {
        dismissed.add(chip.kind)
        added.delete(chip.kind)
        renderChips()
        input.focus()
      })
      remove.setAttribute('aria-label', uiText('chatRemoveContext', { name: chip.label }))
      node.append(el('span', '', chip.label), remove)
      chipsRow.append(node)
    }
    chipsRow.hidden = chipsRow.childElementCount === 0
  }

  function refreshContext(): void {
    if (!open || refreshTimer !== null) return
    refreshTimer = window.setTimeout(() => {
      refreshTimer = null
      // While the panel has focus the editor selection is unchanged; keep the chips steady.
      if (!destroyed) renderChips()
    }, 200)
  }
  document.addEventListener('selectionchange', refreshContext)

  // ---------------------------------------------------------------- @mentions

  function addMention(name: Mention): void {
    const kind: ChipKind = name === 'cite' ? 'bib' : name
    added.add(kind)
    dismissed.delete(kind)
    renderChips()
    if (!chips().some((c) => c.kind === kind)) deps.showToast(uiText('chatNothing', { name }), 'info')
  }

  function updateMenu(): void {
    const typed = /(?:^|\s)@(\w*)$/.exec(input.value.slice(0, input.selectionStart))?.[1]
    const names = typed === undefined ? [] : MENTIONS.filter((m) => m.startsWith(typed))
    menu.replaceChildren()
    for (const name of names) {
      menu.append(
        button('lt-btn lt-btn-sm', `@${name}`, () => {
          const head = input.value.slice(0, input.selectionStart).replace(/@\w*$/, '')
          input.value = head + input.value.slice(input.selectionStart)
          input.setSelectionRange(head.length, head.length)
          menu.hidden = true
          addMention(name)
          input.focus()
        })
      )
    }
    menu.hidden = names.length === 0
  }

  input.addEventListener('input', () => {
    const taken = takeMentions(input.value)
    if (taken.mentions.length) {
      input.value = taken.value
      for (const m of taken.mentions) addMention(m)
    }
    updateMenu()
    input.rows = Math.min(4, input.value.split('\n').length)
  })
  input.addEventListener('focus', () => {
    // Context is shown before anything can be sent.
    if (!open) setOpen(true)
    else renderChips()
  })
  input.addEventListener('keydown', (e) => {
    if (e.isComposing) return
    if (e.key === 'Tab' && !menu.hidden && !e.shiftKey) {
      e.preventDefault()
      ;(menu.firstElementChild as HTMLButtonElement | null)?.click()
    } else if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault()
      if (!menu.hidden) (menu.firstElementChild as HTMLButtonElement | null)?.click()
      else if (!busy) void send()
    }
  })
  root.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return
    e.preventDefault()
    e.stopPropagation()
    if (!menu.hidden) menu.hidden = true
    else {
      setOpen(false)
      deps.getView().focus()
    }
  })

  // ---------------------------------------------------------------- messages

  function applyCode(message: Message, kind: ReplaceKind, code: string): void {
    const target = message.targets?.[kind]
    if (!target) return
    if (target.rel !== deps.getActiveRel()) {
      deps.showToast(uiText('chatOpenFile', { file: target.rel }), 'error')
      return
    }
    const view = deps.getView()
    if (view.state.readOnly) {
      deps.showToast(uiText('chatReadOnly'), 'error')
      return
    }
    const change = locateTarget(view.state.doc.toString(), target, code)
    if (!change) {
      deps.showToast(uiText('chatChanged'), 'error')
      return
    }
    view.dispatch({
      changes: change,
      selection: { anchor: change.from, head: change.from + change.insert.length },
      scrollIntoView: true,
      userEvent: 'input.chat',
      annotations: isolateHistory.of('full')
    })
    view.focus()
    deps.showToast(uiText('chatApplied', { keys: isMacPlatform() ? '⌘Z' : 'Ctrl+Z' }), 'success')
  }

  function insertCode(code: string): void {
    const view = deps.getView()
    if (view.state.readOnly) {
      deps.showToast(uiText('chatReadOnly'), 'error')
      return
    }
    const at = view.state.selection.main.head
    view.dispatch({
      changes: { from: at, insert: code },
      selection: { anchor: at + code.length },
      scrollIntoView: true,
      userEvent: 'input.chat',
      annotations: isolateHistory.of('full')
    })
    view.focus()
  }

  function renderMessage(message: Message, streaming: boolean): HTMLElement {
    const node = el('div', `lt-assistant-msg lt-assistant-${message.role}`)
    node.append(el('div', 'lt-assistant-who', message.role === 'user' ? uiText('chatYou') : message.label ?? uiText('chatTitle')))
    if (message.chips?.length) node.append(el('div', 'lt-assistant-sent', message.chips.join(' · ')))
    if (message.role === 'user') {
      node.append(el('div', 'lt-assistant-text', message.text))
      return node
    }
    for (const segment of parseReply(message.text)) {
      if (segment.type === 'text') {
        node.append(el('div', 'lt-assistant-text', segment.text))
        continue
      }
      const card = el('div', 'lt-assistant-card')
      const pre = el('pre', '', segment.code)
      pre.tabIndex = 0
      card.append(pre)
      if (segment.closed || !streaming) {
        const actions = el('div', 'lt-assistant-actions')
        const copy = button('lt-btn lt-btn-sm', uiText('chatCopy'), () => {
          void copyTextToClipboard(segment.code).then((ok) => {
            if (ok) copy.textContent = uiText('chatCopied')
          })
        })
        actions.append(copy, button('lt-btn lt-btn-sm', uiText('chatInsert'), () => insertCode(segment.code)))
        const kind = segment.replace
        // An unfinished or cut-off block must not replace anything.
        if (kind && segment.closed && !message.error && message.targets?.[kind]) {
          actions.append(button('lt-btn lt-btn-sm lt-assistant-apply', uiText('chatApply'), () => applyCode(message, kind, segment.code)))
        }
        card.append(actions)
      }
      node.append(card)
    }
    if (streaming && !message.text) node.append(el('div', 'lt-assistant-note', uiText('chatThinking')))
    if (message.error) {
      const { code, name, agent } = message.error
      const command = agent === 'codex' ? 'codex login' : 'claude auth login'
      const note = el('div', 'lt-assistant-error', uiText(ERROR_KEYS[code] ?? 'chatErrFailed', { name, command }))
      if (code === 'failed' && message.error.message) note.append(el('div', 'lt-assistant-detail', message.error.message))
      node.append(note)
    }
    if (message.tokens) node.append(el('div', 'lt-assistant-note', uiText('chatTokens', { ...message.tokens })))
    return node
  }

  function renderLog(): void {
    log.replaceChildren(
      ...(messages.length
        ? messages.map((m, i) => renderMessage(m, busy && i === messages.length - 1))
        : [el('div', 'lt-assistant-note', uiText('chatEmpty'))])
    )
    log.scrollTop = log.scrollHeight
  }

  function renderLast(): void {
    const last = messages[messages.length - 1]
    if (!last || !log.lastElementChild) return
    const atBottom = log.scrollHeight - log.scrollTop - log.clientHeight < 40
    log.lastElementChild.replaceWith(renderMessage(last, busy))
    if (atBottom) log.scrollTop = log.scrollHeight
  }

  function setBusy(next: boolean): void {
    busy = next
    sendBtn.textContent = uiText(next ? 'chatStop' : 'chatSend')
    sendBtn.classList.toggle('is-busy', next)
    log.setAttribute('aria-busy', String(next))
    modelSelect.disabled = effortSelect.disabled = next
    sendBtn.disabled = !ready && !next
  }

  function setReady(): void {
    ready = true
    sendBtn.disabled = false
  }

  function stop(): void {
    if (!busy) return
    cancelled = true
    if (runId) void orca.plugin.request('chat.stop', { runId }).catch(() => undefined)
  }

  async function send(): Promise<void> {
    if (busy || !ready) return
    const taken = takeMentions(input.value, true)
    for (const m of taken.mentions) addMention(m)
    const text = taken.value.trim()
    input.value = text
    if (!text) return
    setOpen(true)
    const mine = generation
    cancelled = false
    runId = ''
    setBusy(true)
    let reply: Message | null = null
    try {
      // Taken before any await, so the chips and the Apply targets are what was on screen.
      const picked = chips()
      await loadAgents()
      const blocks = (await Promise.all(picked.map((c) => c.build().catch(() => null)))).filter(
        (b): b is ContextBlock => b !== null
      )
      if (mine !== generation || destroyed) return
      const targets: Targets = {}
      for (const c of picked) {
        // Text too long to send whole was not all seen by the model, so nothing may replace it.
        if (!c.target || c.target.text.length > MAX_BLOCK_CHARS) continue
        if (c.kind === 'selection' || c.kind === 'section') targets[c.kind] = c.target
      }
      const full = buildPrompt(text, blocks, messages)
      const agent = agentOf(choice.agent)
      const name = agent?.name ?? choice.agent
      reply = { role: 'assistant', text: '', label: modelOf()?.label ?? name, targets }
      messages.push({ role: 'user', text, chips: picked.map((c) => c.label) }, reply)
      input.value = ''
      input.rows = 1
      added.clear()
      dismissed.clear()
      renderChips()
      renderLog()
      persist()
      const fail = (code: string, message: string) => {
        reply!.error = { code, message, name, agent: choice.agent }
      }
      const payload = await deps.upload(full)
      const started = await orca.plugin.request(
        'chat.start',
        { sessionId: deps.getSessionId(), ...choice, ...payload },
        { timeoutMs: 45_000 }
      )
      runId = started.runId
      if (cancelled || mine !== generation || destroyed) stop()
      let from = 0
      for (;;) {
        const res = await orca.plugin.request('chat.poll', { runId, from }, { timeoutMs: 30_000 })
        if (mine !== generation || destroyed) break
        reply.text += res.text
        from = res.next
        if (res.tokens) reply.tokens = res.tokens
        if (res.error) fail(res.error.code, res.error.message)
        renderLast()
        if (res.done) break
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      if (runId) void orca.plugin.request('chat.stop', { runId }).catch(() => undefined)
      if (reply) reply.error = { code: 'failed', message, name: agentOf(choice.agent)?.name ?? choice.agent, agent: choice.agent }
      else deps.showToast(message, 'error')
    } finally {
      runId = ''
      setBusy(false)
      if (mine === generation && !destroyed) {
        renderLast()
        persist()
      }
    }
  }

  // ---------------------------------------------------------------- history per project

  function persist(): void {
    if (!projectKey) return
    const kept = messages.slice(-60)
    const last = kept[kept.length - 1]
    // A reply still running may never finish (tab switch), so it is saved as stopped: it cannot be applied.
    if (busy && last?.role === 'assistant') {
      const name = agentOf(choice.agent)?.name ?? choice.agent
      kept[kept.length - 1] = { ...last, error: { code: 'stopped', message: '', name, agent: choice.agent } }
    }
    let json = JSON.stringify({ choice, messages: kept })
    const tooBig = () => new TextEncoder().encode(json).byteLength > MAX_STORED_BYTES
    // Over budget: older replies lose their Apply targets first, then the oldest messages go.
    for (let i = 0; i < kept.length - 1 && tooBig(); i += 1) {
      if (!kept[i].targets) continue
      kept[i] = { ...kept[i], targets: undefined }
      json = JSON.stringify({ choice, messages: kept })
    }
    while (kept.length && tooBig()) {
      kept.shift()
      json = JSON.stringify({ choice, messages: kept })
    }
    try {
      localStorage.setItem(STORE_PREFIX + projectKey, json)
    } catch {
      // Ignore storage unavailability
    }
    void orca.storage?.set(STORE_PREFIX + projectKey, JSON.parse(json)).catch(() => undefined)
  }

  async function restore(key: string): Promise<void> {
    let stored: unknown = await orca.storage?.get(STORE_PREFIX + key).catch(() => null)
    if (!stored) {
      try {
        stored = JSON.parse(localStorage.getItem(STORE_PREFIX + key) ?? 'null')
      } catch {
        stored = null
      }
    }
    if (key !== projectKey) return
    const record = stored as { choice?: Choice; messages?: Message[] } | null
    const saved = Array.isArray(record?.messages)
      ? record.messages.filter((m) => (m?.role === 'user' || m?.role === 'assistant') && typeof m.text === 'string')
      : []
    // `messages` holds only what was said while there was no project yet.
    messages = [...saved, ...messages]
    if (record?.choice && typeof record.choice.agent === 'string') choice = { ...record.choice }
    settleChoice()
    renderPickers()
    renderLog()
  }

  // ---------------------------------------------------------------- text

  function refreshLocale(): void {
    const keys = formatShortcut('toggle-assistant')
    root.setAttribute('aria-label', uiText('chatTitle'))
    title.textContent = uiText('chatTitle')
    resizer.setAttribute('aria-label', uiText('chatResize'))
    modelSelect.setAttribute('aria-label', uiText('chatModel'))
    effortSelect.setAttribute('aria-label', uiText('chatEffort'))
    clearBtn.textContent = uiText('chatClear')
    collapseBtn.title = uiText('chatCollapse', { keys })
    collapseBtn.setAttribute('aria-label', collapseBtn.title)
    expandBtn.title = uiText('chatExpand', { keys })
    expandBtn.setAttribute('aria-label', expandBtn.title)
    input.placeholder = uiText('chatPlaceholder')
    input.setAttribute('aria-label', uiText('chatPlaceholder'))
    sendBtn.textContent = uiText(busy ? 'chatStop' : 'chatSend')
    renderPickers()
    renderChips()
    renderLog()
  }

  refreshLocale()
  applyLayout()

  return {
    element: root,
    toggle() {
      if (open) setOpen(false)
      else {
        setOpen(true)
        input.focus()
      }
    },
    isOpen: () => open,
    async setProject(key, layout) {
      if (typeof layout.height === 'number') height = layout.height
      if (typeof layout.open === 'boolean') setOpen(layout.open, false)
      else applyLayout()
      // An empty key means the document could not attach: chat works, without saved history.
      if (key === projectKey) {
        if (!key) setReady()
        return
      }
      if (projectKey) {
        stop()
        generation += 1
        messages = []
      }
      projectKey = key
      await restore(key)
      setReady()
    },
    refreshContext,
    refreshLocale,
    destroy() {
      stop()
      if (busy) persist()
      destroyed = true
      window.removeEventListener('resize', applyLayout)
      document.removeEventListener('selectionchange', refreshContext)
      if (refreshTimer !== null) window.clearTimeout(refreshTimer)
    }
  }
}
