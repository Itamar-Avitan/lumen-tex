// Floating selection pill tooltip, WAI-ARIA context menu integration, and F12 / Mod-click jump-to-target.
import { completionStatus } from '@codemirror/autocomplete'
import { type EditorState, type Extension, Facet, Prec, type SelectionRange, StateEffect, StateField } from '@codemirror/state'
import { EditorView, type Tooltip, ViewPlugin, keymap, showTooltip } from '@codemirror/view'
import { canReadClipboardText, copyTextToClipboard } from '../clipboard'
import { uiText } from '../i18n/index'
import { detectSmartPaste, type SmartPasteMatch } from '../latex/paste-transforms'
import {
  DEFAULT_CITE_FORMAT_SETTINGS,
  describeCiteFormatPreview,
  detectCiteBraceContext,
  type CiteFormatSettings
} from '../latex/cite-format'
import { formatKeys, formatShortcut } from '../shortcuts'
import { type ContextMenuHandle, type ContextMenuItem, openContextMenu } from '../ui/context-menu'
import { createIcon } from '../ui/icons'
import { type JumpTarget, describeJumpTarget, jumpTargetAt } from './jump-target'
import {
  alignTableColumns,
  findEnclosingAlignableRange,
  indentLess,
  indentMore,
  reindentLatexSelection,
  toggleComment,
  wrapInEnvironment
} from './latex-edit'
import { openComposer } from './review'
import { resolveTracked, suggesting, trackedField } from './track-changes'

export function smartPasteActionLabel(kind: SmartPasteMatch['kind'], citationPreview?: string): string {
  switch (kind) {
    case 'table':
      return uiText('pasteBooktabsTable')
    case 'markdown':
      return uiText('pasteMarkdownToLatex')
    case 'citation':
      return `${uiText('citeLookupBtn')} (${citationPreview || '\\cite{…}'})`
    case 'url':
      return uiText('pasteWrapUrl')
  }
}

export interface EditorActionsHost {
  openComposer?: (mode: 'comment' | 'suggestion') => void
  onCite?: () => void
  onSmartConvertSelection?: (view: EditorView, from: number, to: number, text: string) => void | Promise<void>
  getCiteFormatSettings?: () => CiteFormatSettings
  onAskAgent?: () => void
  canJumpToPdf?: () => { ok: boolean; reason?: string }
  syncForward?: (line: number) => void | Promise<void>
  jumpToTarget?: (target: JumpTarget) => void | Promise<void>
  isSuggesting?: () => boolean
  toggleSuggesting?: () => void
  isTexFile?: () => boolean
  getMenuContainer?: () => HTMLElement | null
  onAcceptTracked?: (ids: readonly string[]) => void
  onRejectTracked?: (ids: readonly string[]) => void
}

export const editorActionsFacet = Facet.define<EditorActionsHost, EditorActionsHost | null>({
  combine: (values) => values[values.length - 1] ?? null
})

export const setPillGate = StateEffect.define<{
  pointerDown?: boolean
  dismissed?: boolean
  focused?: boolean
  composing?: boolean
}>()

export interface PillFieldState {
  pointerDown: boolean
  dismissed: boolean
  focused: boolean
  composing: boolean
  tip: Tooltip | null
}

function pillTooltip(state: EditorState, sel: SelectionRange): Tooltip {
  const above = sel.head === sel.from
  return {
    pos: sel.head,
    above,
    strictSide: false,
    arrow: false,
    create: (view) => {
      const dom = document.createElement('div')
      dom.className = 'lt-sel-pill'
      dom.setAttribute('role', 'toolbar')
      dom.setAttribute('aria-label', uiText('review'))

      const commentBtn = document.createElement('button')
      commentBtn.type = 'button'
      commentBtn.className = 'lt-sel-pill-btn'
      commentBtn.title = uiText('addComment', { keys: formatShortcut('add-comment') })
      commentBtn.setAttribute('aria-keyshortcuts', formatKeys('Mod-Shift-C', false))
      commentBtn.append(createIcon('comment', 'lt-icon lt-sel-pill-icon'))
      const commentLabel = document.createElement('span')
      commentLabel.textContent = uiText('addComment', { keys: '' }).replace(/\s*\(\)\s*$/, '')
      commentBtn.append(commentLabel)
      commentBtn.addEventListener('mousedown', (e) => e.preventDefault())
      commentBtn.addEventListener('click', (e) => {
        e.preventDefault()
        const host = view.state.facet(editorActionsFacet)
        view.dispatch({ effects: setPillGate.of({ dismissed: true }) })
        if (host?.openComposer) host.openComposer('comment')
        else openComposer(view, 'comment')
      })
      dom.append(commentBtn)

      if (!view.state.readOnly) {
        const suggestBtn = document.createElement('button')
        suggestBtn.type = 'button'
        suggestBtn.className = 'lt-sel-pill-btn'
        suggestBtn.title = uiText('suggestEdit', { keys: formatShortcut('add-suggestion') })
        suggestBtn.setAttribute('aria-keyshortcuts', formatKeys('Mod-Shift-E', false))
        suggestBtn.append(createIcon('suggest', 'lt-icon lt-sel-pill-icon'))
        const suggestLabel = document.createElement('span')
        suggestLabel.textContent = uiText('suggestEdit', { keys: '' }).replace(/\s*\(\)\s*$/, '')
        suggestBtn.append(suggestLabel)
        suggestBtn.addEventListener('mousedown', (e) => e.preventDefault())
        suggestBtn.addEventListener('click', (e) => {
          e.preventDefault()
          const host = view.state.facet(editorActionsFacet)
          view.dispatch({ effects: setPillGate.of({ dismissed: true }) })
          if (view.state.facet(suggesting)) {
            view.focus()
            return
          }
          if (host?.openComposer) host.openComposer('suggestion')
          else openComposer(view, 'suggestion')
        })
        dom.append(suggestBtn)

        const citeBtn = document.createElement('button')
        citeBtn.type = 'button'
        citeBtn.className = 'lt-sel-pill-btn'
        citeBtn.title = uiText('cite')
        citeBtn.append(createIcon('book', 'lt-icon lt-sel-pill-icon'))
        const citeLabel = document.createElement('span')
        citeLabel.textContent = uiText('cite')
        citeBtn.append(citeLabel)
        citeBtn.addEventListener('mousedown', (e) => e.preventDefault())
        citeBtn.addEventListener('click', (e) => {
          e.preventDefault()
          const host = view.state.facet(editorActionsFacet)
          view.dispatch({ effects: setPillGate.of({ dismissed: true }) })
          host?.onCite?.()
        })
        dom.append(citeBtn)
      }

      const agentBtn = document.createElement('button')
      agentBtn.type = 'button'
      agentBtn.className = 'lt-sel-pill-btn'
      agentBtn.title = `${uiText('askAgent')} (${formatShortcut('ask-agent')})`
      agentBtn.setAttribute('aria-keyshortcuts', formatKeys('Mod-Shift-A', false))
      agentBtn.append(createIcon('agent', 'lt-icon lt-sel-pill-icon'))
      const agentLabel = document.createElement('span')
      agentLabel.textContent = uiText('askAgent')
      agentBtn.append(agentLabel)
      agentBtn.addEventListener('mousedown', (e) => e.preventDefault())
      agentBtn.addEventListener('click', (e) => {
        e.preventDefault()
        const host = view.state.facet(editorActionsFacet)
        view.dispatch({ effects: setPillGate.of({ dismissed: true }) })
        host?.onAskAgent?.()
      })
      dom.append(agentBtn)

      return {
        dom,
        offset: { x: 0, y: 6 },
        getCoords: (pos) => {
          const c = view.coordsAtPos(pos, above ? 1 : -1)
          const box = view.contentDOM.getBoundingClientRect()
          if (!c) return box
          const w = dom.offsetWidth || 160
          const x = Math.min(Math.max(c.left - 24, box.left + 4), Math.max(box.left + 4, box.right - w - 4))
          return { left: x, right: x + w, top: c.top, bottom: c.bottom }
        }
      }
    }
  }
}

export const pillField = StateField.define<PillFieldState>({
  create: () => ({ pointerDown: false, dismissed: false, focused: false, composing: false, tip: null }),
  update(v, tr) {
    let next = v
    for (const e of tr.effects) {
      if (e.is(setPillGate)) next = { ...next, ...e.value }
    }
    if (tr.selection) next = { ...next, dismissed: false }
    const sel = tr.state.selection.main
    const show =
      !sel.empty &&
      next.focused &&
      !next.pointerDown &&
      !next.dismissed &&
      !next.composing &&
      completionStatus(tr.state) === null
    const tip = show ? pillTooltip(tr.state, sel) : null
    if (next.tip && tip && next.tip.pos === tip.pos && next.tip.above === tip.above) {
      return { ...next, tip: next.tip }
    }
    return { ...next, tip }
  },
  provide: (f) => showTooltip.from(f, (v) => v.tip)
})

const pillTheme = EditorView.baseTheme({
  '.lt-sel-pill': {
    display: 'inline-flex',
    alignItems: 'center',
    gap: '2px',
    height: '28px',
    padding: '2px 4px',
    borderRadius: '999px',
    background: 'var(--lt-popover, #f6f8fa)',
    color: 'var(--lt-popover-fg, #1f2328)',
    border: '1px solid var(--lt-border, #d0d7de)',
    boxShadow: '0 4px 14px rgb(0 0 0 / 0.12)',
    fontSize: '12px'
  },
  '.lt-sel-pill-btn': {
    display: 'inline-flex',
    alignItems: 'center',
    gap: '4px',
    border: 'none',
    background: 'transparent',
    color: 'inherit',
    cursor: 'pointer',
    borderRadius: '999px',
    padding: '2px 8px',
    font: 'inherit',
    lineHeight: '20px'
  }
})

let activeContextMenu: ContextMenuHandle | null = null

function closeActiveContextMenu(): void {
  if (activeContextMenu) {
    const h = activeContextMenu
    activeContextMenu = null
    h.close()
  }
}

function invokeJump(view: EditorView, pos: number): boolean {
  const target = jumpTargetAt(view.state, pos)
  if (!target) return false
  const host = view.state.facet(editorActionsFacet)
  if (host?.jumpToTarget) {
    void host.jumpToTarget(target)
    return true
  }
  if ((target.kind === 'label' || target.kind === 'macro') && target.localPos !== undefined) {
    view.dispatch({
      selection: { anchor: target.localPos },
      effects: EditorView.scrollIntoView(target.localPos, { y: 'center' }),
      userEvent: 'select.jump'
    })
    view.focus()
    return true
  }
  return false
}

export function buildEditorContextMenuItems(
  view: EditorView,
  pos: number,
  options?: { onActionTaken?: () => void }
): ContextMenuItem[] {
  const host = view.state.facet(editorActionsFacet)
  const state = view.state
  const sel = state.selection.main
  const readOnly = state.readOnly
  const isTex = host?.isTexFile ? host.isTexFile() : true
  const pdfCheck = host?.canJumpToPdf ? host.canJumpToPdf() : { ok: false, reason: uiText('noCompiledPdfYet') }
  const target = jumpTargetAt(state, pos)
  const isSugMode = host?.isSuggesting ? host.isSuggesting() : state.facet(suggesting)
  const trackedState = state.field(trackedField, false)
  const hitTrack = trackedState?.list.find((r) => (r.kind === 'insert' ? pos >= r.from && pos <= r.to : pos === r.from))
  const markExternalAction = () => options?.onActionTaken?.()

  const items: ContextMenuItem[] = [
    {
      id: 'jump-pdf',
      label: uiText('jumpToPdf', { keys: '' }).replace(/\s*\(\)\s*$/, ''),
      shortcut: formatShortcut('sync-forward'),
      disabled: !isTex || !pdfCheck.ok,
      reason: !isTex ? uiText('onlyForTexFiles') : pdfCheck.reason,
      onSelect: () => {
        markExternalAction()
        const line = view.state.doc.lineAt(pos).number
        void host?.syncForward?.(line)
      }
    },
    {
      id: 'jump-def',
      label: target ? describeJumpTarget(target) : uiText('jumpToDefinition', { keys: '' }).replace(/\s*\(\)\s*$/, ''),
      shortcut: formatShortcut('jump-to-definition'),
      disabled: !target,
      reason: target ? undefined : uiText('noJumpTargetUnderCursor'),
      onSelect: () => {
        markExternalAction()
        invokeJump(view, pos)
      }
    },
    { kind: 'separator' },
    {
      id: 'comment',
      label: uiText('addComment', { keys: '' }).replace(/\s*\(\)\s*$/, ''),
      shortcut: formatShortcut('add-comment'),
      onSelect: () => {
        markExternalAction()
        if (host?.openComposer) host.openComposer('comment')
        else openComposer(view, 'comment')
      }
    },
    {
      id: 'suggest',
      label: uiText('suggestEdit', { keys: '' }).replace(/\s*\(\)\s*$/, ''),
      shortcut: formatShortcut('add-suggestion'),
      disabled: readOnly,
      reason: readOnly ? uiText('readOnly') : undefined,
      onSelect: () => {
        if (state.facet(suggesting)) return
        markExternalAction()
        if (host?.openComposer) host.openComposer('suggestion')
        else openComposer(view, 'suggestion')
      }
    },
    {
      id: 'cite',
      label: uiText('cite'),
      disabled: readOnly,
      reason: readOnly ? uiText('readOnly') : undefined,
      onSelect: () => {
        markExternalAction()
        host?.onCite?.()
      }
    },
    ...(() => {
      if (readOnly || sel.empty || !isTex || !host?.onSmartConvertSelection) return []
      const selectedText = view.state.sliceDoc(sel.from, sel.to)
      const smart = detectSmartPaste(selectedText)
      if (!smart) return []
      const citePreview =
        smart.kind === 'citation'
          ? describeCiteFormatPreview(host.getCiteFormatSettings?.() ?? DEFAULT_CITE_FORMAT_SETTINGS, {
              forDoiPaste: true,
              insideCiteBraces: detectCiteBraceContext(view.state.doc.toString(), sel.from, sel.to).inside
            })
          : undefined
      return [
        {
          id: 'smart-convert',
          label: smartPasteActionLabel(smart.kind, citePreview),
          onSelect: () => {
            markExternalAction()
            void host.onSmartConvertSelection?.(view, sel.from, sel.to, selectedText)
          }
        } as ContextMenuItem
      ]
    })(),
    {
      id: 'ask-agent',
      label: uiText('askAgent'),
      shortcut: formatShortcut('ask-agent'),
      onSelect: () => {
        markExternalAction()
        host?.onAskAgent?.()
      }
    },
    {
      kind: 'checkbox',
      id: 'toggle-suggesting',
      label: uiText('suggestingMode'),
      shortcut: formatShortcut('toggle-suggesting'),
      checked: isSugMode,
      disabled: readOnly,
      reason: readOnly ? uiText('readOnly') : undefined,
      onSelect: () => {
        host?.toggleSuggesting?.()
      }
    }
  ]

  if (hitTrack) {
    items.push(
      { kind: 'separator' },
      {
        id: 'track-accept',
        label: uiText('accept'),
        disabled: readOnly,
        reason: readOnly ? uiText('readOnly') : undefined,
        onSelect: () => {
          if (host?.onAcceptTracked) host.onAcceptTracked([hitTrack.id])
          else resolveTracked(view, [hitTrack.id], 'accept')
        }
      },
      {
        id: 'track-reject',
        label: uiText('reject'),
        disabled: readOnly || Boolean(hitTrack.orphaned),
        reason: readOnly ? uiText('readOnly') : hitTrack.orphaned ? uiText('orphanedChange') : undefined,
        onSelect: () => {
          if (host?.onRejectTracked) host.onRejectTracked([hitTrack.id])
          else resolveTracked(view, [hitTrack.id], 'reject')
        }
      }
    )
  }

  const canReadClipboard = canReadClipboardText()
  const inAlignable =
    isTex &&
    (Boolean(findEnclosingAlignableRange(state.doc, pos, state.tabSize)) ||
      (!sel.empty && state.sliceDoc(sel.from, sel.to).includes('&')))

  items.push(
    { kind: 'separator' },
    {
      id: 'toggle-comment',
      label: uiText('editToggleComment'),
      shortcut: formatShortcut('toggle-comment'),
      disabled: readOnly,
      reason: readOnly ? uiText('readOnly') : undefined,
      onSelect: () => {
        toggleComment(view)
      }
    },
    {
      id: 'indent-more',
      label: uiText('editIndentLines'),
      shortcut: formatShortcut('indent-more'),
      disabled: readOnly,
      reason: readOnly ? uiText('readOnly') : undefined,
      onSelect: () => {
        indentMore(view)
      }
    },
    {
      id: 'indent-less',
      label: uiText('editOutdentLines'),
      shortcut: formatShortcut('indent-less'),
      disabled: readOnly,
      reason: readOnly ? uiText('readOnly') : undefined,
      onSelect: () => {
        indentLess(view)
      }
    },
    {
      id: 'reindent-selection',
      label: uiText('editReindent'),
      shortcut: formatShortcut('reindent-selection'),
      disabled: readOnly,
      reason: readOnly ? uiText('readOnly') : undefined,
      onSelect: () => {
        reindentLatexSelection(view)
      }
    },
    ...(isTex
      ? [
          {
            id: 'wrap-environment',
            label: uiText('editWrapEnvironment'),
            shortcut: formatShortcut('wrap-environment'),
            disabled: readOnly,
            reason: readOnly ? uiText('readOnly') : undefined,
            onSelect: () => {
              wrapInEnvironment(view)
            }
          } as ContextMenuItem
        ]
      : []),
    ...(inAlignable
      ? [
          {
            id: 'align-table',
            label: uiText('editAlignTable'),
            shortcut: formatShortcut('align-table'),
            disabled: readOnly,
            reason: readOnly ? uiText('readOnly') : undefined,
            onSelect: () => {
              alignTableColumns(view)
            }
          } as ContextMenuItem
        ]
      : []),
    { kind: 'separator' },
    {
      id: 'cut',
      label: uiText('cutLabel'),
      shortcut: formatKeys('Mod-X'),
      disabled: sel.empty || readOnly,
      reason: readOnly ? uiText('readOnly') : sel.empty ? uiText('nothingSelected') : undefined,
      onSelect: async () => {
        const text = view.state.sliceDoc(sel.from, sel.to)
        if (!text) return
        if (await copyTextToClipboard(text)) {
          view.dispatch({ changes: { from: sel.from, to: sel.to, insert: '' }, userEvent: 'delete.cut' })
        }
      }
    },
    {
      id: 'copy',
      label: uiText('copyLabel'),
      shortcut: formatKeys('Mod-C'),
      disabled: sel.empty,
      reason: sel.empty ? uiText('nothingSelected') : undefined,
      onSelect: async () => {
        const text = view.state.sliceDoc(sel.from, sel.to)
        if (!text) return
        await copyTextToClipboard(text)
      }
    }
  )

  if (canReadClipboard) {
    items.push({
      id: 'paste',
      label: uiText('pasteLabel'),
      shortcut: formatKeys('Mod-V'),
      disabled: readOnly,
      reason: readOnly ? uiText('readOnly') : undefined,
      onSelect: async () => {
        try {
          const text = await navigator.clipboard.readText()
          if (text) view.dispatch(view.state.replaceSelection(text))
        } catch {
          // Clipboard permission denied
        }
      }
    })
  }

  return items
}

function openEditorContextMenu(view: EditorView, pos: number, coords: { x: number; y: number }): void {
  closeActiveContextMenu()
  const host = view.state.facet(editorActionsFacet)
  let focusEditorOnClose = true
  const items = buildEditorContextMenuItems(view, pos, {
    onActionTaken: () => {
      focusEditorOnClose = false
    }
  })

  activeContextMenu = openContextMenu(items, coords, {
    container: host?.getMenuContainer?.() ?? view.dom.closest<HTMLElement>('.lt-app') ?? document.body,
    scrollEl: view.scrollDOM,
    ariaLabel: uiText('editorLabel'),
    onClose: (activated) => {
      activeContextMenu = null
      if (!activated || focusEditorOnClose) view.focus()
    }
  })
}

const activePointerCleanups = new WeakMap<EditorView, () => void>()

const menuLifecyclePlugin = ViewPlugin.fromClass(
  class {
    constructor(readonly view: EditorView) {}
    destroy(): void {
      closeActiveContextMenu()
      const cleanup = activePointerCleanups.get(this.view)
      if (cleanup) {
        activePointerCleanups.delete(this.view)
        cleanup()
      }
    }
  }
)

export function handlePillMouseDown(view: EditorView): void {
  activePointerCleanups.get(view)?.()
  view.dispatch({ effects: setPillGate.of({ pointerDown: true }) })
  const removeListeners = () => {
    window.removeEventListener('mouseup', onRelease, true)
    window.removeEventListener('pointercancel', onRelease, true)
    window.removeEventListener('blur', onRelease, true)
  }
  const onRelease = () => {
    removeListeners()
    if (activePointerCleanups.get(view) === removeListeners) {
      activePointerCleanups.delete(view)
    }
    try {
      if (view.dom.isConnected) {
        view.dispatch({ effects: setPillGate.of({ pointerDown: false }) })
      }
    } catch {
      // View destroyed
    }
  }
  activePointerCleanups.set(view, removeListeners)
  window.addEventListener('mouseup', onRelease, true)
  window.addEventListener('pointercancel', onRelease, true)
  window.addEventListener('blur', onRelease, true)
}

export function selectionActionsExtension(host?: EditorActionsHost): Extension {
  const focusEffect = EditorView.focusChangeEffect.of((_state, focusing) => setPillGate.of({ focused: focusing }))

  const domHandlers = EditorView.domEventObservers({
    mousedown(_event, view) {
      handlePillMouseDown(view)
    },
    compositionstart(_event, view) {
      view.dispatch({ effects: setPillGate.of({ composing: true }) })
    },
    compositionend(_event, view) {
      view.dispatch({ effects: setPillGate.of({ composing: false }) })
    }
  })

  const interactiveHandlers = EditorView.domEventHandlers({
    contextmenu(event, view) {
      if (event.shiftKey) return false
      const pos = view.posAtCoords({ x: event.clientX, y: event.clientY })
      if (pos == null) return false
      event.preventDefault()
      const sel = view.state.selection.main
      if (pos < sel.from || pos > sel.to) {
        view.dispatch({ selection: { anchor: pos }, userEvent: 'select.pointer' })
      }
      openEditorContextMenu(view, pos, { x: event.clientX, y: event.clientY })
      return true
    },
    mousedown(event, view) {
      if (event.button !== 0 || (!event.metaKey && !event.ctrlKey)) return false
      const target = event.target instanceof Element ? event.target : null
      if (target?.closest('[data-rt-url]')) return false
      const pos = view.posAtCoords({ x: event.clientX, y: event.clientY })
      if (pos == null) return false
      if (invokeJump(view, pos)) {
        event.preventDefault()
        return true
      }
      return false
    }
  })

  const pillEscKeymap = Prec.high(
    keymap.of([
      {
        key: 'Escape',
        run: (view) => {
          const st = view.state.field(pillField, false)
          if (!st || !st.tip) return false
          view.dispatch({ effects: setPillGate.of({ dismissed: true }) })
          return true
        }
      },
      {
        key: 'F12',
        run: (view) => invokeJump(view, view.state.selection.main.head)
      }
    ])
  )

  return [
    host ? editorActionsFacet.of(host) : [],
    pillField,
    pillTheme,
    focusEffect,
    domHandlers,
    interactiveHandlers,
    menuLifecyclePlugin,
    pillEscKeymap
  ]
}
