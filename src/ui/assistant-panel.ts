// The terminal-style Assistant panel along the bottom. Model and document text is only ever set with
// textContent. Chat never edits a file on its own; Apply and Insert are clicks. Edit mode applies a
// reply's SEARCH/REPLACE blocks once, when that reply finishes.
import { isolateHistory } from '@codemirror/commands'
import type { EditorState, StateEffect, TransactionSpec } from '@codemirror/state'
import type { EditorView } from '@codemirror/view'
import { editSpec, fileNow, highlight } from '../chat/apply-edits'
import { resolveTracked } from '../editor/track-changes'
import {
  EDIT_INSTRUCTIONS,
  narrow,
  parseEdits,
  planEdits,
  planRevert,
  undoRecords,
  type Change,
  type EditReason,
  type EditRefusal,
  type Undo
} from '../chat/edits'
import { ASK_INSTRUCTIONS, errorCount, FIX_INSTRUCTIONS, runFixLoop, setupLines, warningCount, type StopReason } from '../chat/fix'
import {
  buildPrompt,
  fitContext,
  locateTarget,
  headingLines,
  MAX_BLOCK_CHARS,
  MENTIONS,
  parseReply,
  parseSlash,
  sectionRange,
  SLASH,
  SLASH_PROMPTS,
  takeMentions,
  TARGET_CONTEXT_CHARS,
  type ContextBlock,
  type Mention,
  type ReplaceKind,
  type ReplaceTarget,
  type Slash
} from '../chat/prompt'
import { copyTextToClipboard } from '../clipboard'
import { uiText, type UiKey } from '../i18n/index'
import type { BuildReport, ChatAgentChoice, Issue, OutlineEntry } from '../protocol'
import { formatShortcut, isMacPlatform } from '../shortcuts'

const MIN_HEIGHT = 140
const DEFAULT_HEIGHT = 280
const STORE_PREFIX = 'lumen-tex:chat:'
/** One per user, for every project. */
const INSTRUCTIONS_KEY = 'lumen-tex:writing-instructions'
/** The worker's cap too. shortcut: fits one storage value even as 3-byte text; chunk it if the cap grows. */
const MAX_INSTRUCTIONS_CHARS = 20_000
const INSTRUCTIONS_FILE = '~/.config/lumen-tex/assistant-instructions.md'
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
  /** Compiles what is in the editor and waits for it; null when there is no result or `alive` turns false. */
  build(alive: () => boolean): Promise<BuildReport | null>
  /** The last build, without compiling. */
  report(): Promise<BuildReport | null>
  /** The .tex and .bib files that may be edited. */
  getEditableRels(): readonly string[]
  getUnsavedRels(): readonly string[]
  upload(text: string): Promise<{ text?: string; textId?: string }>
  onLayoutChange(state: { open: boolean; height: number }): void
  showToast(message: string, variant?: 'info' | 'success' | 'error'): void
  files: EditHost
}

/** The editor's buffers, as Edit mode needs them. */
export interface EditHost {
  /** The open buffer, or null when the file is not loaded. */
  getState(rel: string): EditorState | null
  /** Loads a project file into a buffer without leaving the current tab. */
  open(rel: string): Promise<void>
  isEditable(rel: string): boolean
  /** Applies to the buffer through the normal save path; returns the view when the file is on screen. */
  dispatch(rel: string, spec: TransactionSpec): EditorView | null
  saveSuggestions(rels: readonly string[]): Promise<void>
}

type EditStyle = 'direct' | 'suggest'

interface EditOutcome {
  style: EditStyle
  status?: 'applied' | 'suggested' | 'reverted' | 'refused' | 'none' | 'unsaved'
  files?: string[]
  refusal?: EditRefusal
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
  /** Set on replies to Edit mode. */
  edit?: EditOutcome
  /** What Fix did, one line each: before the reply, and after it. */
  steps?: string[]
  after?: string[]
  undo?: Array<{ file: string; records: Undo[] }>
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
  build(): Promise<ContextBlock | ContextBlock[] | null>
  target?: ReplaceTarget
}

export interface AssistantPanel {
  element: HTMLElement
  toggle(): void
  isOpen(): boolean
  setProject(projectKey: string, layout: { open?: boolean; height?: number }): Promise<void>
  refreshContext(): void
  refreshLocale(): void
  editInstructions(): void
  destroy(): void
}

const REASON_KEYS: Record<EditReason, UiKey> = {
  malformed: 'chatWhyMalformed',
  notSent: 'chatWhyNotSent',
  readOnly: 'chatWhyReadOnly',
  missing: 'chatWhyMissing',
  ambiguous: 'chatWhyAmbiguous',
  changed: 'chatWhyChanged',
  overlap: 'chatWhyOverlap',
  pending: 'chatWhyPending',
  risky: 'chatWhyRisky',
  lua: 'chatWhyLua'
}
const STOP_KEYS: Record<StopReason, UiKey> = {
  clean: 'chatFixClean',
  fixed: 'chatFixFixed',
  noProgress: 'chatFixNoProgress',
  rounds: 'chatFixRounds',
  refused: 'chatFixRefused',
  noEdits: 'chatFixNoEdits',
  shellEscape: 'chatFixShell',
  noLog: 'chatFixNoLog',
  stopped: 'chatFixStopped',
  noBuild: 'chatFixNoBuild',
  failed: 'chatFixFailed'
}
/** Room left for history and instructions under the worker's prompt cap. */
const MAX_FIX_FILE_CHARS = 400_000

const SLASH_KEYS: Record<Slash, UiKey> = {
  shorten: 'chatCmdShorten',
  formal: 'chatCmdFormal',
  explain: 'chatCmdExplain',
  cite: 'chatCmdCite',
  fix: 'chatCmdFix'
}
type ApiChoice = ChatAgentChoice & { api: true }

const clip = (text: string) => (text.length > 600 ? `${text.slice(0, 600)}…` : text)
const undoKeys = () => (isMacPlatform() ? '⌘Z' : 'Ctrl+Z')

const ERROR_KEYS: Record<string, UiKey> = {
  missing: 'chatErrMissing',
  signed_out: 'chatErrSignedOut',
  bad_key: 'chatErrBadKey',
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
  /** The last model and effort of each provider, so switching back keeps them. */
  let prefs: Record<string, { model: string; effort: string }> = {}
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
  let mode: 'chat' | 'edit' | 'fix' = 'chat'
  let editStyle: EditStyle = 'suggest'
  let reverting = false

  const root = el('section', 'lt-assistant')
  const resizer = el('div', 'lt-assistant-resize')
  resizer.tabIndex = 0
  resizer.setAttribute('role', 'separator')
  resizer.setAttribute('aria-orientation', 'horizontal')
  const header = el('div', 'lt-assistant-header')
  const title = el('span', 'lt-assistant-title')
  const providerSelect = el('select', 'lt-select lt-assistant-provider')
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
  const toggle = (options: ReadonlyArray<readonly [string, UiKey]>, pick: (value: string) => void) => {
    const group = el('span', 'lt-assistant-toggle')
    group.setAttribute('role', 'group')
    const items = options.map(([value, key]) => ({ value, key, node: button('lt-btn lt-btn-sm', '', () => pick(value)) }))
    group.append(...items.map((i) => i.node))
    return {
      group,
      render(current: string, label: UiKey) {
        group.setAttribute('aria-label', uiText(label))
        for (const i of items) {
          i.node.textContent = uiText(i.key)
          i.node.setAttribute('aria-pressed', String(i.value === current))
        }
      }
    }
  }
  const modeToggle = toggle([['chat', 'chatModeChat'], ['edit', 'chatModeEdit'], ['fix', 'chatModeFix']], (v) => {
    mode = v as typeof mode
    renderModes()
    renderChips()
    input.focus()
  })
  const styleToggle = toggle([['direct', 'chatWriteDirect'], ['suggest', 'chatSuggestFirst']], (v) => {
    editStyle = v as EditStyle
    renderModes()
    persist()
  })
  const instructionsBtn = button('lt-btn lt-btn-sm lt-assistant-instructions', '', () =>
    editor.hidden ? openInstructions() : closeInstructions()
  )
  const keysBtn = button('lt-btn lt-btn-sm lt-assistant-keys-btn', '', () => (keyEditor.hidden ? openKeys() : closeKeys()))
  header.append(title, modeToggle.group, providerSelect, modelSelect, effortSelect, keysBtn, instructionsBtn, el('span', 'lt-assistant-spacer'), clearBtn, collapseBtn)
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
  inputRow.append(prompt, input, styleToggle.group, sendBtn, expandBtn)
  const editor = el('div', 'lt-assistant-editor')
  editor.hidden = true
  const editorLabel = el('label')
  editorLabel.htmlFor = 'lt-assistant-instructions-text'
  const editorHelp = el('div', 'lt-assistant-note')
  const editorText = el('textarea')
  editorText.id = 'lt-assistant-instructions-text'
  editorText.maxLength = MAX_INSTRUCTIONS_CHARS
  const editorFile = el('div', 'lt-assistant-note lt-assistant-instructions-file')
  editorFile.hidden = true
  const editorSave = button('lt-btn lt-btn-sm lt-assistant-save', '', () => void saveInstructions(editorText.value))
  const editorClear = button('lt-btn lt-btn-sm', '', () => {
    editorText.value = draft = ''
    void saveInstructions('')
  })
  const editorActions = el('div', 'lt-assistant-actions')
  editorActions.append(editorSave, editorClear)
  editor.append(editorLabel, editorHelp, editorText, editorFile, editorActions)
  const keyEditor = el('div', 'lt-assistant-keys')
  keyEditor.hidden = true
  /** What was typed into the instructions box and not saved; kept while the box is closed. */
  let draft: string | null = null
  editorText.addEventListener('input', () => (draft = editorText.value))
  root.append(resizer, header, editor, keyEditor, log, chipsRow, menu, inputRow)
  sendBtn.disabled = true

  function renderModes(): void {
    modeToggle.render(mode, 'chatMode')
    styleToggle.render(editStyle, 'chatWriteStyle')
    styleToggle.group.hidden = mode === 'chat'
    input.placeholder = uiText(mode === 'edit' ? 'chatEditPlaceholder' : mode === 'fix' ? 'chatFixPlaceholder' : 'chatPlaceholder')
    input.setAttribute('aria-label', input.placeholder)
  }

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
      void readBox().catch(() => undefined)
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

  // ---------------------------------------------------------------- writing instructions

  let boxActive = false
  let fileActive = false

  function renderInstructions(): void {
    const on = boxActive || fileActive
    instructionsBtn.textContent = `${uiText('chatInstructionsButton')}${on ? ' ●' : ''}`
    instructionsBtn.title = on ? uiText('chatInstructions') : ''
    instructionsBtn.setAttribute('aria-expanded', String(!editor.hidden))
    editorFile.hidden = !fileActive
  }

  async function readBox(): Promise<string> {
    // Throws on a failed read: empty would be sent as "none", and saved over the stored text.
    const stored: unknown = await orca.storage?.get(INSTRUCTIONS_KEY).catch((err) => {
      throw new Error(uiText('chatInstructionsReadFailed', { message: err instanceof Error ? err.message : String(err) }))
    })
    const text = typeof stored === 'string' ? stored.slice(0, MAX_INSTRUCTIONS_CHARS) : ''
    boxActive = Boolean(text.trim())
    renderInstructions()
    return text
  }

  async function checkFile(): Promise<void> {
    const res = await orca.plugin.request('chat.agents', {}, { timeoutMs: 45_000 }).catch(() => null)
    if (res) fileActive = Boolean(res.instructionsFile)
    renderInstructions()
  }

  /** Nothing can be typed, saved or cleared until the stored text has been read. */
  function lockEditor(locked: boolean): void {
    editorText.disabled = editorSave.disabled = editorClear.disabled = locked
  }

  function openInstructions(): void {
    if (!open) setOpen(true)
    keyEditor.hidden = true
    keysBtn.setAttribute('aria-expanded', 'false')
    editor.hidden = false
    log.hidden = true
    void checkFile()
    lockEditor(true)
    editorText.value = ''
    void readBox().then(
      (text) => {
        lockEditor(false)
        editorText.value = draft ?? text
        editorText.focus()
      },
      (err: Error) => deps.showToast(err.message, 'error')
    )
  }

  function closeInstructions(): void {
    editor.hidden = true
    log.hidden = false
    renderInstructions()
    input.focus()
  }

  async function saveInstructions(text: string): Promise<void> {
    try {
      if (!orca.storage) throw new Error('storage unavailable')
      await orca.storage.set(INSTRUCTIONS_KEY, text)
    } catch (err) {
      deps.showToast(uiText('chatInstructionsFailed', { message: err instanceof Error ? err.message : String(err) }), 'error')
      return
    }
    boxActive = Boolean(text.trim())
    draft = null
    deps.showToast(uiText('chatInstructionsSaved'), 'success')
    closeInstructions()
  }

  // ---------------------------------------------------------------- API keys

  /** The frame only ever writes and deletes a key; it never asks for one back. */
  async function changeKey(agent: ApiChoice, value: string | null): Promise<void> {
    const name = `api_key_${agent.id}`
    try {
      if (!orca.secrets) throw new Error('unavailable')
      if (value === null) await orca.secrets.delete(name)
      else await orca.secrets.set(name, value)
    } catch {
      // The host's message is not shown: it may quote the value.
      deps.showToast(uiText('chatKeyFailed', { name: agent.name }), 'error')
      return
    }
    deps.showToast(uiText(value === null ? 'chatKeyRemoved' : 'chatKeySaved', { name: agent.name }), 'success')
    await loadAgents(true)
    // A provider that just got its key is the one the user wants.
    const added = value === null ? undefined : agentOf(agent.id)
    if (added?.available) choose(choiceFor(added, prefs[added.id]?.model ?? '', prefs[added.id]?.effort ?? ''))
    else {
      settleChoice()
      renderPickers()
    }
    if (!keyEditor.hidden) renderKeys(value === null ? agent.id : '')
  }

  function renderKeys(focus = ''): void {
    const rows = (agents ?? []).filter((a): a is ApiChoice => Boolean(a.api) && a.id !== 'ollama')
    keyEditor.replaceChildren(el('div', 'lt-assistant-note', uiText('chatKeysHelp')))
    for (const agent of rows) {
      const row = el('form', 'lt-assistant-key')
      row.dataset.agent = agent.id
      const field = el('input')
      field.type = 'password'
      field.autocomplete = 'off'
      field.spellcheck = false
      field.maxLength = 500
      field.id = `lt-assistant-key-${agent.id}`
      field.placeholder = uiText(agent.hasKey ? 'chatKeyStored' : 'chatKeyNone')
      const label = el('label', '', agent.name)
      label.htmlFor = field.id
      const save = el('button', 'lt-btn lt-btn-sm', uiText(agent.hasKey ? 'chatKeyReplace' : 'chatKeyAdd'))
      save.type = 'submit'
      row.append(label, field, save)
      if (agent.hasKey) row.append(button('lt-btn lt-btn-sm lt-assistant-key-remove', uiText('chatKeyRemove'), () => void changeKey(agent, null)))
      row.addEventListener('submit', (e) => {
        e.preventDefault()
        const value = field.value.trim()
        if (!value) return field.focus()
        field.value = ''
        if (/^[\x21-\x7e]+$/.test(value)) void changeKey(agent, value)
        else deps.showToast(uiText('chatKeyInvalid'), 'error')
      })
      keyEditor.append(row)
      if (agent.id === focus) field.focus()
    }
  }

  function openKeys(agent = ''): void {
    if (!open) setOpen(true)
    editor.hidden = true
    renderInstructions()
    keyEditor.hidden = false
    log.hidden = true
    keysBtn.setAttribute('aria-expanded', 'true')
    void loadAgents().then(() => {
      if (!keyEditor.hidden) renderKeys(agent || 'anthropic-api')
    })
  }

  function closeKeys(): void {
    // Anything half typed goes with the fields.
    keyEditor.replaceChildren()
    keyEditor.hidden = true
    log.hidden = false
    keysBtn.setAttribute('aria-expanded', 'false')
    input.focus()
  }

  // ---------------------------------------------------------------- agents & models

  const agentOf = (id: string) => agents?.find((a) => a.id === id)
  const modelOf = () => agentOf(choice.agent)?.models.find((m) => m.id === choice.model)

  function loadAgents(refresh = false): Promise<void> {
    if (agents && !refresh) return Promise.resolve()
    // A listing already on its way was asked before the keys changed.
    if (refresh && agentsLoading) return agentsLoading.then(() => loadAgents(true))
    agentsLoading ??= orca.plugin
      .request('chat.agents', refresh ? { refresh: true } : {}, { timeoutMs: 45_000 })
      .then((res) => {
        agents = res.agents
        fileActive = Boolean(res.instructionsFile)
        renderInstructions()
        settleChoice()
        renderPickers()
      })
      .catch((err) => deps.showToast(err instanceof Error ? err.message : String(err), 'error'))
      .finally(() => {
        agentsLoading = null
      })
    return agentsLoading
  }

  /** Each request is paid for, so Lumen never picks such a provider or its model by itself. */
  const billed = (a: ChatAgentChoice) => a.api === true && a.id !== 'ollama'

  /** The provider's remembered model and effort when still listed, else its default (none when billed). */
  function choiceFor(agent: ChatAgentChoice, model: string, effort: string): Choice {
    let found = agent.models.find((m) => m.id === model)
    if (!billed(agent)) found ??= agent.models.find((m) => m.isDefault) ?? agent.models[0]
    const kept = found?.efforts.some((e) => e.value === effort) ? effort : ''
    // With no list to check against, a remembered id is kept for next time.
    return { agent: agent.id, model: found?.id ?? (billed(agent) && !agent.models.length ? model : ''), effort: kept }
  }

  /** Keeps the saved choice when it is still listed, else the first installed agent's default model. */
  function settleChoice(): void {
    if (!agents) return
    let agent = agentOf(choice.agent)
    if (!agent?.available) agent = agents.find((a) => a.available && !billed(a)) ?? agent ?? agents[0]
    if (!agent) return
    const last = agent.id === choice.agent ? choice : prefs[agent.id]
    choice = choiceFor(agent, last?.model ?? '', last?.effort ?? '')
  }

  function fill(select: HTMLSelectElement, options: ReadonlyArray<{ value: string; label: string; disabled?: boolean }>, value: string): void {
    select.replaceChildren(
      ...options.map((o) => {
        const option = el('option', '', o.label)
        option.value = o.value
        option.disabled = Boolean(o.disabled)
        return option
      })
    )
    select.value = value
  }

  const needsKey = (a: ChatAgentChoice) => a.api === true && a.id !== 'ollama' && !a.hasKey

  function providerLabel(a: ChatAgentChoice): string {
    if (needsKey(a)) return uiText('chatAddKey', { name: a.name })
    if (a.error === 'bad_key') return uiText('chatKeyRefused', { name: a.name })
    if (a.available) return a.name
    return uiText(a.id === 'ollama' ? 'chatNotRunning' : 'chatNotInstalled', { name: a.name })
  }

  function renderPickers(): void {
    const providers = (agents ?? []).map((a) => ({
      value: a.id,
      label: providerLabel(a),
      disabled: !a.available && !needsKey(a)
    }))
    fill(providerSelect, providers, choice.agent)
    const agent = agentOf(choice.agent)
    const listed = (agent?.models ?? []).map((m) => ({ value: m.id, label: m.label }))
    if (agent && billed(agent)) {
      if (!choice.model) listed.unshift({ value: '', label: uiText('chatChooseModel') })
      else if (!listed.length) listed.push({ value: choice.model, label: choice.model })
    } else if (!listed.length) listed.push({ value: '', label: uiText('chatDefault') })
    fill(modelSelect, listed, choice.model)
    const efforts = [{ value: '', label: uiText('chatDefault') }, ...(modelOf()?.efforts ?? [])]
    fill(effortSelect, efforts.map((e) => ({ value: e.value, label: `${uiText('chatEffort')}: ${e.label}` })), choice.effort)
  }

  function choose(next: Choice): void {
    choice = next
    prefs[next.agent] = { model: next.model, effort: next.effort }
    renderPickers()
    persist()
  }

  providerSelect.addEventListener('change', () => {
    const agent = agentOf(providerSelect.value)
    if (!agent) return
    if (needsKey(agent)) {
      providerSelect.value = choice.agent
      openKeys(agent.id)
      return
    }
    prefs[choice.agent] = { model: choice.model, effort: choice.effort }
    const last = prefs[agent.id]
    choose(choiceFor(agent, last?.model ?? '', last?.effort ?? ''))
  })
  modelSelect.addEventListener('change', () => {
    const agent = agentOf(choice.agent)
    if (agent) choose(choiceFor(agent, modelSelect.value, choice.effort))
  })
  effortSelect.addEventListener('change', () => choose({ ...choice, effort: effortSelect.value }))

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
      const pre = doc.sliceString(Math.max(0, from - TARGET_CONTEXT_CHARS), from)
      const post = doc.sliceString(to, Math.min(doc.length, to + TARGET_CONTEXT_CHARS))
      const l = lines(from, to)
      if (!dismissed.has(kind)) targetText += text
      out.push({
        kind,
        label,
        target: { rel, from, text, pre, post },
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
        // Edit mode sends each file under its own name, from the open buffer, so it can be edited.
        build: mode === 'edit'
          ? () =>
              Promise.all(
                bibs.map(async (b) => ({
                  kind: 'file' as const,
                  file: b,
                  text: deps.files.getState(b)?.doc.toString() ?? (await deps.readFile(b))
                }))
              )
          : async () => ({
              kind: 'bib',
              file: bibs.join(' '),
              text: (await Promise.all(bibs.map((b) => deps.readFile(b)))).join('\n')
            })
      })
    }
    if (added.has('file') || (mode === 'edit' && rel)) {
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
    // Fix picks its own context after compiling, so there are two ready questions instead of chips.
    if (mode === 'fix') {
      chipsRow.append(
        el('span', 'lt-assistant-note', uiText('chatFixChip')),
        button('lt-btn lt-btn-sm lt-assistant-why', uiText('chatFixWhy'), () => void send('chatFixWhy')),
        button('lt-btn lt-btn-sm lt-assistant-setup', uiText('chatFixSetup'), () => void send('chatFixSetup'))
      )
      chipsRow.hidden = false
      return
    }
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
    const commands = el('span', 'lt-assistant-commands')
    commands.append(...SLASH.map((name) => {
      const quick = button('lt-btn lt-btn-sm', `/${name}`, () => void send(undefined, name))
      quick.title = uiText(SLASH_KEYS[name])
      return quick
    }))
    chipsRow.append(commands)
    chipsRow.hidden = false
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
    // A command typed in full is left alone, so Enter sends it.
    const slash = /^\/([a-z]*)$/.exec(input.value)?.[1]
    if (slash !== undefined) {
      const found = SLASH.filter((c) => c.startsWith(slash) && c !== slash)
      menu.replaceChildren(
        ...found.map((name) =>
          button('lt-btn lt-btn-sm', `/${name} · ${uiText(SLASH_KEYS[name])}`, () => {
            input.value = `/${name} `
            menu.hidden = true
            input.focus()
          })
        )
      )
      menu.hidden = found.length === 0
      return
    }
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
    else if (!editor.hidden) closeInstructions()
    else if (!keyEditor.hidden) closeKeys()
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

  // ---------------------------------------------------------------- edit mode

  async function load(files: Iterable<string>): Promise<void> {
    for (const file of files) {
      if (!deps.files.getState(file) && deps.files.isEditable(file)) await deps.files.open(file).catch(() => undefined)
    }
  }

  /** Returns the ids of the suggestion marks it made. */
  function write(file: string, changes: readonly Change[], author?: string): string[] {
    const spec = editSpec(deps.files.getState(file)!, changes, author)
    const ids = ((spec.effects ?? []) as ReadonlyArray<StateEffect<{ id: string }>>).map((e) => e.value.id)
    const view = deps.files.dispatch(file, spec)
    if (!view) return ids
    let shift = 0
    const ranges = changes.map((c) => {
      const from = c.from + shift
      shift += c.insert.length - (c.to - c.from)
      return { from, to: from + c.insert.length }
    })
    highlight(view, ranges)
    return ids
  }

  /** Rejects the reply's own marks, which puts the text back as it was. */
  function takeBack(file: string, ids: readonly string[]): void {
    resolveTracked({
      get state() { return deps.files.getState(file)! },
      dispatch: (spec: TransactionSpec) => void deps.files.dispatch(file, spec)
    } as unknown as EditorView, ids, 'reject')
  }

  /** All of a reply's blocks or none. Called once, from send(), for a reply that finished. */
  async function applyEdits(reply: Message, sent: ReadonlyMap<string, string>, author: string, alive: () => boolean, guard = false): Promise<void> {
    const outcome = reply.edit!
    const segments = parseEdits(reply.text)
    const named = segments.flatMap((s) => (s.type === 'edit' && sent.has(s.file) ? [s.file] : []))
    await load(new Set(named))
    if (!alive()) return
    // From here to the last dispatch nothing awaits, so the buffers cannot change under the plan.
    const plan = planEdits(segments, sent, (file) => {
      const state = deps.files.getState(file)
      return state ? fileNow(state, deps.files.isEditable(file)) : null
    }, guard)
    if (!plan.ok) {
      outcome.status = 'refused'
      outcome.refusal = plan.refusal
      return
    }
    if (!plan.files.size) {
      outcome.status = 'none'
      return
    }
    outcome.files = [...plan.files.keys()]
    const suggest = outcome.style === 'suggest'
    if (!suggest) reply.undo = []
    const marks: Array<[string, string[]]> = []
    for (const [file, changes] of plan.files) {
      reply.undo?.push({ file, records: undoRecords(deps.files.getState(file)!.doc.toString(), changes) })
      marks.push([file, write(file, changes, suggest ? author : undefined)])
    }
    outcome.status = suggest ? 'suggested' : 'applied'
    if (!suggest) return
    try {
      await deps.files.saveSuggestions(outcome.files)
    } catch (err) {
      // Unsaved marks do not survive a restart, and the text would then pass as accepted.
      for (const [file, ids] of marks) takeBack(file, ids)
      outcome.status = 'unsaved'
      deps.showToast(uiText('chatEditsSaveFailed', { message: err instanceof Error ? err.message : String(err) }), 'error')
    }
  }

  async function revert(message: Message): Promise<void> {
    if (reverting || busy || !message.undo) return
    reverting = true
    const mine = generation
    try {
      await load(message.undo.map((u) => u.file))
      if (mine !== generation || destroyed || !message.undo) return
      // Newest first (Fix may have edited a file in several rounds), all checked on copies before any write.
      const copies = new Map<string, EditorState>()
      const planned: Array<{ file: string; changes: Change[] }> = []
      for (const { file, records } of [...message.undo].reverse()) {
        const state = copies.get(file) ?? deps.files.getState(file)
        const now = state && fileNow(state, deps.files.isEditable(file))
        const changes = now && !now.readOnly ? planRevert(now.text, records) : null
        // A suggestion made on the same text since then counts as a change.
        if (!changes || changes.some((c) => now!.pending.some((p) => p.from <= c.to && p.to >= c.from))) {
          deps.showToast(uiText('chatRevertRefused', { file }), 'error')
          return
        }
        planned.push({ file, changes })
        copies.set(file, state!.update(editSpec(state!, changes)).state)
      }
      for (const { file, changes } of planned) write(file, changes)
      message.undo = undefined
      message.edit!.status = 'reverted'
      persist()
      renderLog()
    } finally {
      reverting = false
    }
  }

  function renderEdits(node: HTMLElement, message: Message, streaming: boolean): void {
    let edits = 0
    for (const segment of parseEdits(message.text)) {
      if (segment.type === 'text') {
        node.append(el('div', 'lt-assistant-text', segment.text))
        continue
      }
      edits += 1
      const card = el('div', 'lt-assistant-card lt-assistant-edit')
      card.append(el('div', 'lt-assistant-file', segment.file || '?'))
      if (!segment.closed && streaming) card.append(el('div', 'lt-assistant-note', uiText('chatEditPending')))
      else {
        for (const [tag, text] of [['del', segment.search], ['ins', segment.replace]] as const) {
          const pre = el('pre')
          pre.tabIndex = 0
          pre.append(el(tag, '', clip(text)))
          card.append(pre)
        }
      }
      node.append(card)
    }
    // A reply that failed before writing any block only needs its error.
    if (streaming || (!edits && (message.error || (message.steps && message.edit!.status !== 'reverted')))) return
    const { status, refusal, files = [] } = message.edit!
    const list = files.join(', ')
    let line = ''
    if (status === 'applied') line = uiText('chatEditsApplied', { files: list, keys: undoKeys() })
    else if (status === 'suggested') line = uiText('chatEditsSuggested', { files: list })
    else if (status === 'reverted') line = uiText('chatEditsReverted')
    else if (status === 'refused' && refusal) {
      line = uiText('chatEditsRefused', { block: refusal.block, file: refusal.file || '?', why: uiText(REASON_KEYS[refusal.reason]) })
    } else if (status === 'none' || !edits) line = uiText('chatEditsNone')
    else line = uiText('chatEditsNotApplied')
    const note = el('div', status === 'refused' ? 'lt-assistant-error lt-assistant-outcome' : 'lt-assistant-note lt-assistant-outcome', line)
    node.append(note)
  }

  function renderMessage(message: Message, streaming: boolean): HTMLElement {
    const node = el('div', `lt-assistant-msg lt-assistant-${message.role}`)
    node.append(el('div', 'lt-assistant-who', message.role === 'user' ? uiText('chatYou') : message.label ?? uiText('chatTitle')))
    if (message.chips?.length) node.append(el('div', 'lt-assistant-sent', message.chips.join(' · ')))
    if (message.role === 'user') {
      node.append(el('div', 'lt-assistant-text', message.text))
      return node
    }
    const steps = (lines?: string[]) => {
      if (!lines?.length) return
      const list = el('ul', 'lt-assistant-steps')
      list.append(...lines.map((line) => el('li', '', line)))
      node.append(list)
    }
    steps(message.steps)
    if (message.edit) renderEdits(node, message, streaming)
    for (const segment of message.edit ? [] : parseReply(message.text)) {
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
    if (streaming && !message.text && !message.steps) node.append(el('div', 'lt-assistant-note', uiText('chatThinking')))
    if (message.undo && !streaming) {
      node.append(button('lt-btn lt-btn-sm lt-assistant-revert', uiText('chatRevert'), () => void revert(message)))
    }
    if (message.error) {
      const { code, name, agent } = message.error
      const command = agent === 'codex' ? 'codex login' : agent === 'antigravity' ? 'agy login' : 'claude auth login'
      const note = el('div', 'lt-assistant-error', uiText(ERROR_KEYS[code] ?? 'chatErrFailed', { name, command }))
      if (code === 'failed' && message.error.message) note.append(el('div', 'lt-assistant-detail', message.error.message))
      node.append(note)
    }
    steps(message.after)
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
    providerSelect.disabled = modelSelect.disabled = effortSelect.disabled = next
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

  /** One model call, streamed into `reply`. False when it failed or the panel moved on. */
  async function stream(full: string, reply: Message, mine: number): Promise<boolean> {
    const payload = await deps.upload(full)
    const box = await readBox()
    const instructions = box.trim() ? await deps.upload(box) : undefined
    const started = await orca.plugin.request(
      'chat.start',
      { sessionId: deps.getSessionId(), ...choice, ...payload, instructions },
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
      if (res.error) {
        const name = agentOf(choice.agent)?.name ?? choice.agent
        reply.error = { code: res.error.code, message: res.error.message, name, agent: choice.agent }
      }
      renderLast()
      if (res.done) break
    }
    runId = ''
    return !reply.error && mine === generation && !destroyed && !cancelled
  }

  const newReply = (edit?: EditOutcome): Message => ({
    role: 'assistant',
    text: '',
    label: modelOf()?.label ?? agentOf(choice.agent)?.name ?? choice.agent,
    edit,
    steps: [],
    after: []
  })

  /** What a Fix request carries: the report, how the document is built, and the files it may edit. */
  async function fixContext(report: BuildReport): Promise<{ blocks: ContextBlock[]; sent: Map<string, string> }> {
    const known = deps.getEditableRels().filter((r) => /\.(tex|bib)$/i.test(r))
    const match = (file: string) => {
      const f = file.replace(/\\/g, '/').replace(/^\.\//, '')
      if (known.includes(f)) return f
      const near = known.filter((r) => f.endsWith(`/${r}`) || r.endsWith(`/${f}`))
      return near.length === 1 ? near[0] : undefined
    }
    const rank = { error: 0, warning: 1, badbox: 2 }
    const issues = report.issues.filter((i) => i.severity !== 'badbox').sort((a, b) => rank[a.severity] - rank[b.severity])
    const root = match(report.root)
    const wanted = [root, match(deps.getActiveRel()), ...issues.map((i) => (i.file ? match(i.file) : undefined))]
    const sent = new Map<string, string>()
    let size = 0
    const add = async (rel: string | undefined) => {
      if (!rel || sent.has(rel)) return
      await load([rel])
      const text = deps.files.getState(rel)?.doc.toString()
      // Only a file sent whole may be edited.
      if (text === undefined || text.length > MAX_BLOCK_CHARS || size + text.length > MAX_FIX_FILE_CHARS) return
      size += text.length
      sent.set(rel, text)
    }
    for (const rel of wanted) await add(rel)
    const bib = () =>
      [...sent.values()].some((t) => /\\(?:bibliography\{|addbibresource)/.test(t)) || issues.some((i) => /citation|bib/i.test(i.message))
    if (bib()) for (const rel of known.filter((r) => /\.bib$/i.test(r)).slice(0, 4)) await add(rel)
    const setup = [
      `engine: ${report.engine} (setting: ${report.engineSetting}); latexmk: ${report.latexmk ? 'yes' : 'no'}; shell escape: ${report.shellEscape ? 'possible' : 'off'}`,
      `main file: ${root ?? report.root}`,
      `editable .bib files: ${known.filter((r) => /\.bib$/i.test(r)).join(', ') || 'none'}`,
      ...report.requirements.map((r) => `missing: ${r.title}. ${r.detail}`),
      setupLines(root ? (sent.get(root) ?? '') : '')
    ].join('\n')
    return {
      sent,
      blocks: [
        { kind: 'errors', text: issues.slice(0, 40).map((i) => `${i.severity}: ${i.file ?? '?'}:${i.line ?? '?'} ${i.message}`).join('\n') || 'none' },
        { kind: 'log', text: report.logExcerpt },
        { kind: 'build', text: setup },
        ...[...sent].map(([file, text]) => ({ kind: 'file' as const, file, text }))
      ]
    }
  }

  const readLog = (key: 'chatFixReadLog' | 'chatFixRecompiled', report: BuildReport) =>
    uiText(key, { errors: errorCount(report), warnings: warningCount(report) })

  /**
   * Fix mode: compile, ask, apply, recompile, at most three times. With a ready question it only
   * explains. `track` hands each new reply to the caller, so a failure lands on the right one.
   */
  async function runFix(text: string, explainOnly: boolean, mine: number, track: (reply: Message) => void): Promise<void> {
    const alive = () => mine === generation && !destroyed && !cancelled
    const style = editStyle
    const author = agentOf(choice.agent)?.name ?? choice.agent
    let reply = newReply(explainOnly ? undefined : { style })
    track(reply)
    const history = [...messages]
    messages.push({ role: 'user', text, chips: [uiText('chatFixChip')] }, reply)
    renderLog()
    persist()
    const step = (line: string) => {
      if (mine !== generation || destroyed) return
      ;(reply.text ? reply.after! : reply.steps!).push(line)
      renderLast()
    }
    let builds = 0
    let latest: BuildReport | null = null
    const build = async () => {
      step(uiText('chatFixCompiling'))
      const report = await deps.build(alive)
      latest = report
      if (mine !== generation || destroyed) return null
      ;(reply.text ? reply.after! : reply.steps!).pop()
      if (report) step(readLog(builds++ ? 'chatFixRecompiled' : 'chatFixReadLog', report))
      return report
    }

    if (explainOnly) {
      const report = await build()
      if (!report) return step(uiText(cancelled ? 'chatFixStopped' : 'chatFixNoBuild'))
      const context = await fixContext(report)
      if (!alive()) return step(uiText('chatFixStopped'))
      await stream(buildPrompt(`${ASK_INSTRUCTIONS}\n\n${text}`, context.blocks, history), reply, mine)
      return
    }

    const undo: NonNullable<Message['undo']> = []
    const changed = new Set<string>()
    let sent = new Map<string, string>()
    let holder: Message | undefined
    const reason = await runFixLoop({
      alive,
      build,
      ask: async (report, round) => {
        if (round > 1) {
          reply = newReply({ style })
          track(reply)
          messages.push(reply)
          renderLog()
        }
        const context = await fixContext(report)
        if (!alive()) return 'failed'
        sent = context.sent
        step(uiText('chatFixAsking', { round, name: author, files: [...sent.keys()].join(', ') || '—' }))
        const full = buildPrompt(`${FIX_INSTRUCTIONS}\n\n${text}`, context.blocks, [...history, ...messages.slice(history.length, -1)])
        if (!(await stream(full, reply, mine))) return 'failed'
        return parseEdits(reply.text).some((e) => e.type === 'edit') ? 'edits' : 'none'
      },
      shellEscape: async () => (await deps.report())?.shellEscape ?? true,
      apply: async () => {
        await applyEdits(reply, sent, author, alive, true)
        const status = reply.edit!.status
        if (status !== 'applied' && status !== 'suggested') return false
        for (const file of reply.edit!.files ?? []) changed.add(file)
        // One Revert takes back every round. It is stored now, as the run may not reach its end.
        undo.push(...(reply.undo ?? []))
        if (undo.length) {
          if (holder) holder.undo = undefined
          holder = reply
          reply.undo = [...undo]
          persist()
          if (mine === generation && !destroyed) renderLog()
        }
        return true
      }
    })
    if (mine !== generation || destroyed) return
    step(uiText(STOP_KEYS[cancelled ? 'stopped' : reason]))
    if (reason === 'noLog' && !cancelled) {
      const built = latest as BuildReport | null
      const problem = built?.issues[0]?.message ?? built?.requirements[0]?.title
      if (problem) step(problem)
    }
    if (changed.size) {
      const unsaved = deps.getUnsavedRels().filter((r) => changed.has(r))
      step(uiText('chatFixNotSaved'))
      if (unsaved.length) step(uiText('chatFixUnsaved', { files: unsaved.join(', ') }))
      if (style === 'suggest') step(uiText('chatFixReview'))
    }
  }

  async function send(question?: 'chatFixWhy' | 'chatFixSetup', quick?: Slash): Promise<void> {
    if (busy || !ready) return
    // A chip or a ready question leaves the draft alone, mentions included.
    const taken = question || quick ? null : takeMentions(input.value, true)
    for (const m of taken?.mentions ?? []) addMention(m)
    const typed = taken?.value.trim() ?? ''
    // A quick chip sends its command and leaves what is in the box.
    const slash = question ? null : quick ? { command: quick, rest: '' } : parseSlash(typed)
    const shown = quick ? `/${quick}` : question ? uiText(question) : typed || (mode === 'fix' ? uiText('chatFixDefault') : '')
    if (taken) input.value = typed
    menu.hidden = true
    if (!shown) return
    if (slash?.command === 'fix') mode = 'fix'
    else if (slash && (mode === 'fix' || slash.command === 'explain' || slash.command === 'cite')) mode = 'chat'
    if (slash) renderModes()
    if (slash?.command === 'cite') addMention('cite')
    if ((slash?.command === 'shorten' || slash?.command === 'formal') && !chips().some((c) => c.kind === 'selection' || c.kind === 'section')) {
      deps.showToast(uiText('chatCmdNeedsText', { name: `/${slash.command}` }), 'info')
      return
    }
    const text = slash?.command === 'fix' ? slash.rest || uiText('chatFixDefault') : shown
    const asked = slash && slash.command !== 'fix' ? [SLASH_PROMPTS[slash.command], slash.rest].filter(Boolean).join('\n') : text
    setOpen(true)
    const mine = generation
    cancelled = false
    runId = ''
    setBusy(true)
    let reply: Message | null = null
    try {
      // Taken before any await, so the chips and the Apply targets are what was on screen.
      const picked = mode === 'fix' ? [] : chips()
      // Cleared now, so what is typed while the context loads is not wiped. A ready question keeps the draft.
      if (!question && !quick) {
        input.value = ''
        input.rows = 1
      }
      const edit: EditOutcome | undefined = mode === 'edit' ? { style: editStyle } : undefined
      await loadAgents()
      if (mode === 'fix') {
        await runFix(text, Boolean(question), mine, (r) => (reply = r))
        return
      }
      const blocks = (await Promise.all(picked.map((c) => c.build().catch(() => null)))).flatMap((b) => b ?? [])
      if (mine !== generation || destroyed) return
      // What did not fit whole was not all seen by the model: it may not be edited or replaced.
      const whole = fitContext(blocks).whole
      const targets: Targets = {}
      for (const c of picked) {
        if (!c.target || !whole.some((b) => b.kind === c.kind)) continue
        if (c.kind === 'selection' || c.kind === 'section') targets[c.kind] = c.target
      }
      const sent = new Map(whole.flatMap((b) => (b.kind === 'file' && b.file ? [[b.file, b.text] as const] : [])))
      const full = buildPrompt(edit ? `${EDIT_INSTRUCTIONS}\n\n${asked}` : asked, blocks, messages)
      const name = agentOf(choice.agent)?.name ?? choice.agent
      reply = { role: 'assistant', text: '', label: modelOf()?.label ?? name, targets, edit }
      messages.push({ role: 'user', text, chips: picked.map((c) => c.label) }, reply)
      added.clear()
      dismissed.clear()
      renderChips()
      renderLog()
      persist()
      const alive = () => mine === generation && !destroyed && !cancelled
      if ((await stream(full, reply, mine)) && edit) {
        // Edits are compiled as soon as they land, so guard them when that compile may run commands.
        const guard = (await deps.report())?.commandsAllowed ?? true
        await applyEdits(reply, sent, name, alive, guard)
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      if (runId) void orca.plugin.request('chat.stop', { runId }).catch(() => undefined)
      const failed = reply as Message | null
      if (failed) failed.error = { code: 'failed', message, name: agentOf(choice.agent)?.name ?? choice.agent, agent: choice.agent }
      else {
        if (!question && !quick) input.value = input.value ? `${shown}\n${input.value}` : shown
        deps.showToast(message, 'error')
      }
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
    if (busy && last?.role === 'assistant' && !last.edit?.status) {
      const name = agentOf(choice.agent)?.name ?? choice.agent
      kept[kept.length - 1] = { ...last, error: { code: 'stopped', message: '', name, agent: choice.agent } }
    }
    const encode = () => JSON.stringify({ choice, prefs, editStyle, messages: kept })
    let json = encode()
    const tooBig = () => new TextEncoder().encode(json).byteLength > MAX_STORED_BYTES
    // Over budget: older replies lose Apply and Revert first, then the oldest messages go.
    for (let i = 0; i < kept.length && tooBig(); i += 1) {
      if (!kept[i].targets && !kept[i].undo) continue
      kept[i] = { ...kept[i], targets: undefined, undo: undefined }
      json = encode()
    }
    while (kept.length && tooBig()) {
      kept.shift()
      json = encode()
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
    const record = stored as { choice?: Choice; prefs?: typeof prefs; editStyle?: EditStyle; messages?: Message[] } | null
    const saved = Array.isArray(record?.messages)
      ? record.messages.filter((m) => (m?.role === 'user' || m?.role === 'assistant') && typeof m.text === 'string')
      : []
    // `messages` holds only what was said while there was no project yet.
    messages = [...saved, ...messages]
    if (record?.choice && typeof record.choice.agent === 'string') choice = { ...record.choice }
    // v1.4.0 saved only the current choice; it becomes that provider's remembered one.
    prefs = record?.prefs ?? (record?.choice ? { [choice.agent]: { model: choice.model, effort: choice.effort } } : {})
    editStyle = record?.editStyle === 'direct' ? 'direct' : 'suggest'
    renderModes()
    settleChoice()
    renderPickers()
    renderLog()
  }

  // ---------------------------------------------------------------- text

  function refreshLocale(): void {
    const keys = formatShortcut('toggle-assistant')
    root.setAttribute('aria-label', uiText('chatTitle'))
    title.textContent = uiText('chatTitle')
    editorLabel.textContent = uiText('chatInstructionsLabel')
    editorHelp.textContent = uiText('chatInstructionsHelp')
    editorText.placeholder = uiText('chatInstructionsExample')
    editorFile.textContent = uiText('chatInstructionsFile', { path: INSTRUCTIONS_FILE })
    editorSave.textContent = uiText('chatInstructionsSave')
    editorClear.textContent = uiText('chatInstructionsClear')
    keysBtn.textContent = uiText('chatKeysButton')
    keyEditor.setAttribute('aria-label', uiText('chatKeysButton'))
    if (!keyEditor.hidden) renderKeys()
    renderInstructions()
    resizer.setAttribute('aria-label', uiText('chatResize'))
    providerSelect.setAttribute('aria-label', uiText('chatProvider'))
    modelSelect.setAttribute('aria-label', uiText('chatModel'))
    effortSelect.setAttribute('aria-label', uiText('chatEffort'))
    clearBtn.textContent = uiText('chatClear')
    collapseBtn.title = uiText('chatCollapse', { keys })
    collapseBtn.setAttribute('aria-label', collapseBtn.title)
    expandBtn.title = uiText('chatExpand', { keys })
    expandBtn.setAttribute('aria-label', expandBtn.title)
    renderModes()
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
    editInstructions: openInstructions,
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
