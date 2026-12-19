import { isolateHistory } from '@codemirror/commands'
import {
  Annotation,
  type EditorState,
  type Extension,
  Facet,
  RangeSetBuilder,
  StateEffect,
  StateField
} from '@codemirror/state'
import { Decoration, type DecorationSet, EditorView, GutterMarker, gutter, hoverTooltip, WidgetType } from '@codemirror/view'
import { uiText } from '../i18n/index'
import { CONFLICT_END, CONFLICT_MINE, CONFLICT_OUTSIDE } from '../merge'
import { createIcon } from '../ui/icons'
import { fromOutside } from './setup'

export const MAX_OUTSIDE_EDITS_PER_FILE = 50
export const AGENT_EVENT_MATCH_WINDOW_MS = 3000

export interface OutsideEditAttribution {
  agent: string
  terminalId?: string
  at: number
  file?: string
}

export interface OutsideEditRecord {
  id: string
  from: number
  to: number
  oldText: string
  newText: string
  agent: string | null
  terminalId?: string
  at: number
}

export interface AgentLensOptions {
  onJumpToTerminal?: (terminalId: string) => void
  onChange?: (records: readonly OutsideEditRecord[]) => void
}

export const outsideEditMeta = Annotation.define<OutsideEditAttribution | null>()
export const skipOutsideLens = Annotation.define<boolean>()

export const dropOutsideEditEffect = StateEffect.define<string>()
export const clearOutsideEditsEffect = StateEffect.define<void>()
export const addOutsideEditsEffect = StateEffect.define<OutsideEditRecord[]>()
export const attributeOutsideEditsEffect = StateEffect.define<OutsideEditAttribution>()
export const setAgentLensEnabledEffect = StateEffect.define<boolean>()

const agentLensOptionsFacet = Facet.define<AgentLensOptions, AgentLensOptions>({
  combine(values) {
    return values[values.length - 1] ?? {}
  }
})

export const agentLensEnabledField = StateField.define<boolean>({
  create: () => true,
  update(value, tr) {
    for (const e of tr.effects) {
      if (e.is(setAgentLensEnabledEffect)) return e.value
    }
    return value
  }
})

export function setAgentLensEnabled(view: EditorView, enabled: boolean): void {
  if (view.state.field(agentLensEnabledField, false) === undefined) return
  view.dispatch({ effects: setAgentLensEnabledEffect.of(enabled) })
}

let nextEditSeq = 1
function makeOutsideEditId(): string {
  return `oe_${Date.now().toString(36)}_${(nextEditSeq++).toString(36)}`
}

// Pending agent.edited events queue (matched within 3s to next fromOutside transaction)
interface PendingAgentEvent extends OutsideEditAttribution {
  projectDir: string
  rel: string
}
const pendingAgentEvents: PendingAgentEvent[] = []

function normRel(p: string): string {
  return p.replace(/\\/g, '/').replace(/^\.\//, '')
}

function filesMatch(a: string | undefined, b: string | undefined): boolean {
  if (!a || !b) return true
  const na = normRel(a)
  const nb = normRel(b)
  return na === nb || na.endsWith(`/${nb}`) || nb.endsWith(`/${na}`)
}

function prunePendingEvents(now: number): void {
  while (pendingAgentEvents.length > 0 && now - pendingAgentEvents[0].at > AGENT_EVENT_MATCH_WINDOW_MS) {
    pendingAgentEvents.shift()
  }
  if (pendingAgentEvents.length > 50) {
    pendingAgentEvents.splice(0, pendingAgentEvents.length - 50)
  }
}

export function recordPendingAgentEdit(event: {
  projectDir: string
  file: string
  rel: string
  agent: string
  terminalId?: string
  at: number
}): void {
  const now = Date.now()
  prunePendingEvents(now)
  pendingAgentEvents.push({
    projectDir: event.projectDir,
    file: event.file,
    rel: event.rel,
    agent: event.agent,
    terminalId: event.terminalId,
    at: event.at || now
  })
}

export function consumePendingAgentEdit(fileOrRel?: string, now = Date.now()): OutsideEditAttribution | null {
  prunePendingEvents(now)
  for (let i = pendingAgentEvents.length - 1; i >= 0; i -= 1) {
    const ev = pendingAgentEvents[i]
    if (now - ev.at <= AGENT_EVENT_MATCH_WINDOW_MS && filesMatch(ev.rel || ev.file, fileOrRel)) {
      pendingAgentEvents.splice(i, 1)
      return {
        agent: ev.agent,
        terminalId: ev.terminalId,
        at: ev.at,
        file: ev.rel || ev.file
      }
    }
  }
  return null
}

/** Retroactively attributes recent unattributed outside edits on `view` if an `agent.edited` hook arrived right after `fromOutside`. */
export function applyAgentAttribution(view: EditorView, attribution: OutsideEditAttribution): boolean {
  const records = getOutsideEdits(view.state)
  const hasRecent = records.some((r) => r.agent === null && Math.abs(attribution.at - r.at) <= AGENT_EVENT_MATCH_WINDOW_MS)
  if (!hasRecent) return false
  view.dispatch({ effects: attributeOutsideEditsEffect.of(attribution) })
  return true
}

function mapOutsideRecords(records: readonly OutsideEditRecord[], tr: { docChanged: boolean; changes: { mapPos(pos: number, assoc?: number): number } }): OutsideEditRecord[] {
  if (!tr.docChanged || records.length === 0) return [...records]
  const mapped: OutsideEditRecord[] = []
  for (const rec of records) {
    if (rec.from === rec.to) {
      const pos = tr.changes.mapPos(rec.from, 1)
      mapped.push({ ...rec, from: pos, to: pos })
      continue
    }
    const newFrom = tr.changes.mapPos(rec.from, 1)
    const newTo = tr.changes.mapPos(rec.to, -1)
    if (newFrom > newTo) {
      // User deleted the entire edited region; drop record.
      continue
    }
    mapped.push({ ...rec, from: newFrom, to: newTo })
  }
  return mapped
}

export const outsideEditsField = StateField.define<readonly OutsideEditRecord[]>({
  create: () => [],
  update(value, tr) {
    let next = mapOutsideRecords(value, tr)

    for (const e of tr.effects) {
      if (e.is(clearOutsideEditsEffect)) {
        next = []
      } else if (e.is(dropOutsideEditEffect)) {
        next = next.filter((r) => r.id !== e.value)
      } else if (e.is(addOutsideEditsEffect)) {
        next = [...next, ...e.value]
      } else if (e.is(attributeOutsideEditsEffect)) {
        const attr = e.value
        next = next.map((r) =>
          r.agent === null && Math.abs(attr.at - r.at) <= AGENT_EVENT_MATCH_WINDOW_MS
            ? { ...r, agent: attr.agent, terminalId: attr.terminalId ?? r.terminalId }
            : r
        )
      }
    }

    if (tr.docChanged && tr.annotation(fromOutside) && !tr.annotation(skipOutsideLens)) {
      const explicitMeta = tr.annotation(outsideEditMeta)
      const attr = explicitMeta !== undefined ? explicitMeta : consumePendingAgentEdit(undefined, Date.now())
      const now = attr?.at ?? Date.now()
      const captured: OutsideEditRecord[] = []
      tr.changes.iterChanges((fromA, toA, fromB, toB, inserted) => {
        const oldText = tr.startState.doc.sliceString(fromA, toA)
        const newText = inserted.toString()
        if (oldText === newText) return
        captured.push({
          id: makeOutsideEditId(),
          from: fromB,
          to: toB,
          oldText,
          newText,
          agent: attr?.agent ?? null,
          terminalId: attr?.terminalId,
          at: now
        })
      })
      if (captured.length > 0) {
        next = [...next, ...captured]
      }
    }

    if (next.length > MAX_OUTSIDE_EDITS_PER_FILE) {
      next = next.slice(next.length - MAX_OUTSIDE_EDITS_PER_FILE)
    }
    return next
  }
})

export function getOutsideEdits(state: EditorState): readonly OutsideEditRecord[] {
  return state.field(outsideEditsField, false) ?? []
}

export function keepOutsideEdit(view: EditorView, id: string): boolean {
  const records = getOutsideEdits(view.state)
  if (!records.some((r) => r.id === id)) return false
  view.dispatch({ effects: dropOutsideEditEffect.of(id) })
  return true
}

export function keepAllOutsideEdits(view: EditorView): boolean {
  if (getOutsideEdits(view.state).length === 0) return false
  view.dispatch({ effects: clearOutsideEditsEffect.of() })
  return true
}

/** Reverts a single outside edit in one normal undoable transaction (`Mod-Z` restores the outside edit). */
export function revertOutsideEdit(view: EditorView, id: string): boolean {
  if (view.state.readOnly) return false
  const rec = getOutsideEdits(view.state).find((r) => r.id === id)
  if (!rec) return false
  const from = Math.max(0, Math.min(view.state.doc.length, rec.from))
  const to = Math.max(from, Math.min(view.state.doc.length, rec.to))
  view.dispatch({
    changes: { from, to, insert: rec.oldText },
    effects: dropOutsideEditEffect.of(rec.id),
    annotations: isolateHistory.of('full'),
    userEvent: 'agent.revert'
  })
  return true
}

/** Jumps to the next pending outside edit after the current cursor position (wrapping around). */
export function nextOutsideEdit(view: EditorView): OutsideEditRecord | null {
  const records = getOutsideEdits(view.state)
  if (records.length === 0) return null
  const head = view.state.selection.main.head
  const sorted = [...records].sort((a, b) => a.from - b.from)
  const target = sorted.find((r) => r.from > head) ?? sorted[0]
  view.dispatch({
    selection: { anchor: target.from },
    effects: EditorView.scrollIntoView(target.from, { y: 'center' }),
    userEvent: 'select.agentEdit'
  })
  view.focus()
  return target
}

function lineRangeForRecord(state: EditorState, rec: OutsideEditRecord): { startLine: number; endLine: number } {
  const doc = state.doc
  const from = Math.max(0, Math.min(doc.length, rec.from))
  const to = Math.max(from, Math.min(doc.length, rec.to))
  const startLine = doc.lineAt(from).number
  let endPos = to
  if (to > from && doc.lineAt(to).from === to) {
    endPos = Math.max(from, to - 1)
  }
  const endLine = doc.lineAt(endPos).number
  return { startLine, endLine }
}

const agentEditLineDeco = Decoration.line({ class: 'cm-lt-agent-edit-line' })

const agentLensLineDecos = EditorView.decorations.compute([outsideEditsField, agentLensEnabledField], (state) => {
  if (state.field(agentLensEnabledField, false) === false) return Decoration.none
  const records = getOutsideEdits(state)
  if (records.length === 0) return Decoration.none
  const lines = new Set<number>()
  for (const rec of records) {
    const { startLine, endLine } = lineRangeForRecord(state, rec)
    for (let ln = startLine; ln <= endLine; ln += 1) {
      lines.add(ln)
    }
  }
  const builder = new RangeSetBuilder<Decoration>()
  for (const lineNo of [...lines].sort((a, b) => a - b)) {
    builder.add(state.doc.line(lineNo).from, state.doc.line(lineNo).from, agentEditLineDeco)
  }
  return builder.finish()
})

function formatRelativeAge(at: number, now = Date.now()): string {
  const diffSec = Math.max(0, Math.floor((now - at) / 1000))
  if (diffSec < 15) return 'just now'
  if (diffSec < 60) return `${diffSec}s ago`
  const diffMin = Math.floor(diffSec / 60)
  if (diffMin < 60) return `${diffMin} min ago`
  const diffHr = Math.floor(diffMin / 60)
  return `${diffHr}h ago`
}

function recordLabel(rec: OutsideEditRecord): string {
  return rec.agent ? rec.agent : uiText('agentChangedOnDisk')
}

class AgentEditMarker extends GutterMarker {
  constructor(readonly label: string) {
    super()
  }
  override eq(other: AgentEditMarker): boolean {
    return other.label === this.label
  }
  override toDOM(): HTMLElement {
    const el = document.createElement('span')
    el.className = 'cm-lt-agent-gutter-marker'
    el.title = this.label
    el.setAttribute('aria-label', this.label)
    return el
  }
}

const agentLensGutter = gutter({
  class: 'cm-lt-agent-gutter',
  lineMarker(view, line) {
    if (view.state.field(agentLensEnabledField, false) === false) return null
    const records = getOutsideEdits(view.state)
    if (records.length === 0) return null
    const lineNo = view.state.doc.lineAt(line.from).number
    for (const rec of records) {
      const { startLine, endLine } = lineRangeForRecord(view.state, rec)
      if (lineNo >= startLine && lineNo <= endLine) {
        return new AgentEditMarker(`${recordLabel(rec)} · ${formatRelativeAge(rec.at)}`)
      }
    }
    return null
  },
  lineMarkerChange(update) {
    return (
      update.state.field(outsideEditsField, false) !== update.startState.field(outsideEditsField, false) ||
      update.state.field(agentLensEnabledField, false) !== update.startState.field(agentLensEnabledField, false)
    )
  }
})

const agentLensHoverTooltip = hoverTooltip(
  (view, pos) => {
    if (view.state.field(agentLensEnabledField, false) === false) return null
    const records = getOutsideEdits(view.state)
    if (records.length === 0) return null
    const lineNo = view.state.doc.lineAt(pos).number
    const hits = records.filter((rec) => {
      const { startLine, endLine } = lineRangeForRecord(view.state, rec)
      return lineNo >= startLine && lineNo <= endLine
    })
    if (hits.length === 0) return null
    const rec = hits[hits.length - 1]
    const ln = view.state.doc.line(lineNo)
    const opts = view.state.facet(agentLensOptionsFacet)

    return {
      pos: ln.from,
      end: ln.to,
      above: true,
      create: () => {
        const dom = document.createElement('div')
        dom.className = 'cm-lt-agent-tooltip'

        const header = document.createElement('div')
        header.className = 'cm-lt-agent-tooltip-head'
        header.append(
          createIcon('agent', 'lt-icon lt-icon-xs'),
          document.createTextNode(`${recordLabel(rec)} · ${formatRelativeAge(rec.at)}`)
        )

        const actions = document.createElement('div')
        actions.className = 'cm-lt-agent-tooltip-actions'

        const keepBtn = document.createElement('button')
        keepBtn.type = 'button'
        keepBtn.className = 'lt-btn lt-btn-sm lt-primary-btn'
        keepBtn.textContent = uiText('agentEditKeep')
        keepBtn.addEventListener('click', () => keepOutsideEdit(view, rec.id))

        const revertBtn = document.createElement('button')
        revertBtn.type = 'button'
        revertBtn.className = 'lt-btn lt-btn-sm'
        revertBtn.textContent = uiText('agentEditRevert')
        revertBtn.addEventListener('click', () => revertOutsideEdit(view, rec.id))

        const diffBox = document.createElement('div')
        diffBox.className = 'lt-sug-diff cm-lt-agent-diff'
        diffBox.hidden = true

        const delEl = document.createElement('div')
        delEl.className = 'lt-sug-del'
        delEl.textContent = rec.oldText ? `- ${rec.oldText}` : '- (empty)'

        const addEl = document.createElement('div')
        addEl.className = 'lt-sug-add'
        addEl.textContent = rec.newText ? `+ ${rec.newText}` : '+ (deleted)'
        diffBox.append(delEl, addEl)

        const diffBtn = document.createElement('button')
        diffBtn.type = 'button'
        diffBtn.className = 'lt-btn lt-btn-sm'
        diffBtn.textContent = uiText('agentEditDiff')
        diffBtn.addEventListener('click', () => {
          diffBox.hidden = !diffBox.hidden
        })

        actions.append(keepBtn, revertBtn, diffBtn)

        if (rec.terminalId && opts.onJumpToTerminal) {
          const termId = rec.terminalId
          const jumpHandler = opts.onJumpToTerminal
          const termBtn = document.createElement('button')
          termBtn.type = 'button'
          termBtn.className = 'lt-btn lt-btn-sm'
          termBtn.textContent = uiText('agentJumpToTerminal')
          termBtn.addEventListener('click', () => jumpHandler(termId))
          actions.append(termBtn)
        }

        dom.append(header, actions, diffBox)
        return { dom }
      }
    }
  },
  { hoverTime: 220 }
)

// ------------------------------------------------------------------ Conflict Blocks

export interface ConflictBlock {
  from: number
  to: number
  outsideText: string
  mineText: string
  line: number
}

/** Finds all `CONFLICT_OUTSIDE ... CONFLICT_MINE ... CONFLICT_END` blocks in `docText`. */
export function findConflictBlocks(docText: string): ConflictBlock[] {
  const blocks: ConflictBlock[] = []
  const lines = docText.split('\n')
  const starts: number[] = []
  let offset = 0
  for (const line of lines) {
    starts.push(offset)
    offset += line.length + 1
  }

  let i = 0
  while (i < lines.length) {
    const clean = lines[i].replace(/\r$/, '')
    if (clean === CONFLICT_OUTSIDE) {
      let mineIdx = -1
      let endIdx = -1
      for (let j = i + 1; j < lines.length; j += 1) {
        const cur = lines[j].replace(/\r$/, '')
        if (cur === CONFLICT_OUTSIDE) break
        if (cur === CONFLICT_MINE && mineIdx === -1) {
          mineIdx = j
        } else if (cur === CONFLICT_END && mineIdx !== -1) {
          endIdx = j
          break
        }
      }
      if (mineIdx !== -1 && endIdx !== -1) {
        const outsideLines = lines.slice(i + 1, mineIdx).map((l) => l.replace(/\r$/, ''))
        const mineLines = lines.slice(mineIdx + 1, endIdx).map((l) => l.replace(/\r$/, ''))
        const from = starts[i]
        const to = starts[endIdx] + lines[endIdx].length
        blocks.push({
          from,
          to,
          outsideText: outsideLines.join('\n'),
          mineText: mineLines.join('\n'),
          line: i + 1
        })
        i = endIdx + 1
        continue
      }
    }
    i += 1
  }

  return blocks
}

/** Resolves a merge conflict block with one normal undoable CM6 transaction. */
export function resolveConflictBlock(
  view: EditorView,
  block: ConflictBlock,
  choice: 'outside' | 'mine' | 'both'
): boolean {
  if (view.state.readOnly) return false
  const lb = view.state.lineBreak
  let insert: string
  if (choice === 'outside') {
    insert = block.outsideText
  } else if (choice === 'mine') {
    insert = block.mineText
  } else {
    insert = [block.outsideText, block.mineText].filter((s) => s.length > 0).join('\n')
  }
  if (lb !== '\n') {
    insert = insert.replace(/\n/g, lb)
  }

  let from = Math.max(0, Math.min(view.state.doc.length, block.from))
  let to = Math.max(from, Math.min(view.state.doc.length, block.to))
  if (insert === '') {
    // Avoid leaving a blank line behind when resolving to empty
    if (to < view.state.doc.length && view.state.doc.sliceString(to, to + lb.length) === lb) {
      to += lb.length
    } else if (from >= lb.length && view.state.doc.sliceString(from - lb.length, from) === lb) {
      from -= lb.length
    }
  }

  view.dispatch({
    changes: { from, to, insert },
    annotations: isolateHistory.of('full'),
    userEvent: 'conflict.resolve'
  })
  return true
}

class ConflictWidget extends WidgetType {
  constructor(readonly block: ConflictBlock) {
    super()
  }
  override eq(other: ConflictWidget): boolean {
    return (
      other.block.from === this.block.from &&
      other.block.to === this.block.to &&
      other.block.outsideText === this.block.outsideText &&
      other.block.mineText === this.block.mineText
    )
  }
  override toDOM(view: EditorView): HTMLElement {
    const wrap = document.createElement('div')
    wrap.className = 'lt-conflict-widget'
    wrap.setAttribute('role', 'region')
    wrap.setAttribute('aria-label', 'Merge conflict')

    const header = document.createElement('div')
    header.className = 'lt-conflict-header'

    const title = document.createElement('span')
    title.className = 'lt-conflict-title'
    title.textContent = `Merge conflict (line ${this.block.line})`

    const btns = document.createElement('div')
    btns.className = 'lt-conflict-actions'

    const mkBtn = (label: string, choice: 'outside' | 'mine' | 'both', primary = false) => {
      const btn = document.createElement('button')
      btn.type = 'button'
      btn.className = primary ? 'lt-btn lt-btn-sm lt-primary-btn' : 'lt-btn lt-btn-sm'
      btn.textContent = label
      btn.addEventListener('mousedown', (e) => e.preventDefault())
      btn.addEventListener('click', () => {
        resolveConflictBlock(view, this.block, choice)
      })
      return btn
    }

    btns.append(
      mkBtn(uiText('agentConflictKeepOutside'), 'outside'),
      mkBtn(uiText('agentConflictKeepMine'), 'mine', true),
      mkBtn(uiText('agentConflictKeepBoth'), 'both')
    )
    header.append(title, btns)

    const panes = document.createElement('div')
    panes.className = 'lt-conflict-panes'

    const outsidePane = document.createElement('div')
    outsidePane.className = 'lt-conflict-pane lt-conflict-pane-outside'
    const outsideLbl = document.createElement('div')
    outsideLbl.className = 'lt-conflict-pane-label'
    outsideLbl.textContent = uiText('agentLensOutsideLabel')
    const outsidePre = document.createElement('pre')
    outsidePre.className = 'lt-conflict-code'
    outsidePre.textContent = this.block.outsideText || '(empty)'
    outsidePane.append(outsideLbl, outsidePre)

    const minePane = document.createElement('div')
    minePane.className = 'lt-conflict-pane lt-conflict-pane-mine'
    const mineLbl = document.createElement('div')
    mineLbl.className = 'lt-conflict-pane-label'
    mineLbl.textContent = uiText('agentLensMineLabel')
    const minePre = document.createElement('pre')
    minePre.className = 'lt-conflict-code'
    minePre.textContent = this.block.mineText || '(empty)'
    minePane.append(mineLbl, minePre)

    panes.append(outsidePane, minePane)
    wrap.append(header, panes)
    return wrap
  }
  override ignoreEvent(): boolean {
    return true
  }
}

function buildConflictDecorations(state: EditorState): DecorationSet {
  const blocks = findConflictBlocks(state.doc.toString())
  if (blocks.length === 0) return Decoration.none
  const builder = new RangeSetBuilder<Decoration>()
  for (const block of blocks) {
    builder.add(
      block.from,
      block.to,
      Decoration.replace({ widget: new ConflictWidget(block), block: true })
    )
  }
  return builder.finish()
}

function hasConflictMarkerHint(tr: {
  state: EditorState
  changes: { iterChangedRanges(f: (fromA: number, toA: number, fromB: number, toB: number) => void): void }
}): boolean {
  let found = false
  const doc = tr.state.doc
  tr.changes.iterChangedRanges((_fromA, _toA, fromB, toB) => {
    if (found) return
    const startLine = doc.lineAt(Math.max(0, Math.min(doc.length, fromB))).number
    const endLine = doc.lineAt(Math.max(0, Math.min(doc.length, toB))).number
    for (let ln = startLine; ln <= endLine; ln += 1) {
      const txt = doc.line(ln).text
      if (txt.includes('<<<<<<<') || txt.includes('=======') || txt.includes('>>>>>>>')) {
        found = true
        return
      }
    }
  })
  return found
}

function changeTouchesDecos(
  decos: DecorationSet,
  changes: { iterChangedRanges(f: (fromA: number, toA: number, fromB: number, toB: number) => void): void }
): boolean {
  let touched = false
  changes.iterChangedRanges((fromA, toA) => {
    if (touched) return
    decos.between(Math.max(0, fromA - 1), toA + 1, () => {
      touched = true
      return false
    })
  })
  return touched
}

export const conflictDecoField = StateField.define<DecorationSet>({
  create: (state) => buildConflictDecorations(state),
  update(value, tr) {
    if (!tr.docChanged) return value
    if (value === Decoration.none) {
      return hasConflictMarkerHint(tr) ? buildConflictDecorations(tr.state) : value
    }
    if (changeTouchesDecos(value, tr.changes) || hasConflictMarkerHint(tr)) {
      return buildConflictDecorations(tr.state)
    }
    return value.map(tr.changes)
  },
  provide: (field) => EditorView.decorations.from(field)
})

const outsideEditsChangeListener = EditorView.updateListener.of((update) => {
  const prev = update.startState.field(outsideEditsField, false)
  const next = update.state.field(outsideEditsField, false)
  if (prev !== next && next) {
    update.state.facet(agentLensOptionsFacet).onChange?.(next)
  }
})

export function agentLensExtension(options: AgentLensOptions = {}): Extension {
  return [
    agentLensOptionsFacet.of(options),
    agentLensEnabledField,
    outsideEditsField,
    conflictDecoField,
    agentLensLineDecos,
    agentLensGutter,
    agentLensHoverTooltip,
    outsideEditsChangeListener
  ]
}
