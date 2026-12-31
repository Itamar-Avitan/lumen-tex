import assert from 'node:assert/strict'
import { test } from 'node:test'
import { autocompletion, closeCompletion, completionStatus, startCompletion } from '@codemirror/autocomplete'
import { EditorState, Transaction, type TransactionSpec } from '@codemirror/state'
import type { EditorView } from '@codemirror/view'
import { setUiLocale } from '../i18n/index'
import {
  buildEditorContextMenuItems,
  handlePillMouseDown,
  pillField,
  selectionActionsExtension,
  setPillGate
} from './selection-actions'

test('pillField respects empty selection, focus, pointerDown, dismissed, completion, and head side', () => {
  let state = EditorState.create({
    doc: 'Hello world from Lumen TeX.',
    extensions: [
      autocompletion({ override: [() => ({ from: 0, options: [{ label: 'alpha' }] })] }),
      selectionActionsExtension()
    ]
  })

  // Empty selection + unfocused -> null
  assert.equal(state.field(pillField).tip, null)

  // Focus + non-empty forward selection -> non-null, above: false (head === to)
  state = state.update({
    selection: { anchor: 0, head: 5 },
    effects: setPillGate.of({ focused: true })
  }).state
  let tip = state.field(pillField).tip
  assert.ok(tip !== null)
  assert.equal(tip.above, false)
  assert.equal(tip.pos, 5)

  // Backward selection -> above: true (head === from)
  state = state.update({
    selection: { anchor: 11, head: 6 }
  }).state
  tip = state.field(pillField).tip
  assert.ok(tip !== null)
  assert.equal(tip.above, true)
  assert.equal(tip.pos, 6)

  // pointerDown -> null
  state = state.update({ effects: setPillGate.of({ pointerDown: true }) }).state
  assert.equal(state.field(pillField).tip, null)

  // pointerDown false -> back
  state = state.update({ effects: setPillGate.of({ pointerDown: false }) }).state
  assert.ok(state.field(pillField).tip !== null)

  // dismissed -> null, new selection clears dismissed
  state = state.update({ effects: setPillGate.of({ dismissed: true }) }).state
  assert.equal(state.field(pillField).tip, null)
  state = state.update({ selection: { anchor: 0, head: 5 } }).state
  assert.ok(state.field(pillField).tip !== null)

  // Active completion -> completionStatus !== null -> pill suppressed
  const headlessObj: { state: EditorState; dispatch: (...specs: (Transaction | TransactionSpec)[]) => void } = {
    state,
    dispatch(...specs: (Transaction | TransactionSpec)[]) {
      const tr =
        specs.length === 1 && specs[0] instanceof Transaction
          ? specs[0]
          : this.state.update(...(specs as TransactionSpec[]))
      this.state = tr.state
    }
  }
  const headless = headlessObj as unknown as EditorView
  assert.equal(startCompletion(headless), true)
  assert.notEqual(completionStatus(headless.state), null)
  assert.equal(headless.state.field(pillField).tip, null)
  assert.equal(closeCompletion(headless), true)
  assert.equal(completionStatus(headless.state), null)
  assert.ok(headless.state.field(pillField).tip !== null)
  state = headless.state

  // Empty selection -> null
  state = state.update({ selection: { anchor: 3, head: 3 } }).state
  assert.equal(state.field(pillField).tip, null)

  // Composing -> null
  state = state.update({
    selection: { anchor: 0, head: 5 },
    effects: setPillGate.of({ composing: true })
  }).state
  assert.equal(state.field(pillField).tip, null)
})

test('selection pill and context menu expose Cite and Ask Agent callbacks and localize Cut/Copy/Paste and reasons', () => {
  const prevDoc = (globalThis as { document?: unknown }).document
  const makeEl = (tag: string): Record<string, unknown> => {
    const listeners = new Map<string, Array<(e: unknown) => void>>()
    const children: unknown[] = []
    const attrs = new Map<string, string>()
    const el: Record<string, unknown> = {
      tagName: tag.toUpperCase(),
      children,
      className: '',
      title: '',
      type: '',
      textContent: '',
      setAttribute(k: string, v: string) {
        attrs.set(k, v)
      },
      getAttribute(k: string) {
        return attrs.get(k) ?? null
      },
      append(...nodes: unknown[]) {
        for (const n of nodes) children.push(n)
      },
      addEventListener(type: string, fn: (e: unknown) => void) {
        const list = listeners.get(type) ?? []
        list.push(fn)
        listeners.set(type, list)
      },
      click() {
        for (const fn of listeners.get('click') ?? []) fn({ preventDefault() {}, stopPropagation() {} })
      }
    }
    return el
  }
  ;(globalThis as { document?: unknown }).document = {
    createElement: (tag: string) => makeEl(tag),
    createElementNS: (_ns: string, tag: string) => makeEl(tag)
  }

  let cited = 0
  let asked = 0
  try {
    setUiLocale('de')
    const state = EditorState.create({
      doc: 'Hello world from Lumen TeX.',
      selection: { anchor: 0, head: 5 },
      extensions: [
        selectionActionsExtension({
          onCite: () => {
            cited += 1
          },
          onAskAgent: () => {
            asked += 1
          }
        })
      ]
    })
    const activeState = state.update({ effects: setPillGate.of({ focused: true }) }).state
    const tip = activeState.field(pillField).tip
    assert.ok(tip)

    const viewStub = {
      state: activeState,
      dispatched: [] as TransactionSpec[],
      dispatch(spec: TransactionSpec) {
        this.dispatched.push(spec)
      }
    }
    const rendered = tip.create(viewStub as unknown as EditorView)
    const buttons = (rendered.dom as unknown as { children: Array<Record<string, unknown>> }).children
    assert.equal(buttons.length, 4)

    const citeBtn = buttons[2]
    const agentBtn = buttons[3]
    assert.equal(citeBtn.title, 'Zitieren')
    assert.equal((citeBtn.getAttribute as (k: string) => string | null)('aria-keyshortcuts'), null)
    assert.ok(String(agentBtn.title).includes('Agenten fragen'))
    ;(citeBtn.click as () => void)()
    ;(agentBtn.click as () => void)()
    assert.equal(cited, 1)
    assert.equal(asked, 1)

    const items = buildEditorContextMenuItems(viewStub as unknown as EditorView, 0)
    type ActionItem = Exclude<(typeof items)[number], { kind: 'separator' }>
    const byId = new Map(items.filter((i): i is ActionItem => i.kind !== 'separator' && Boolean(i.id)).map((i) => [i.id!, i]))
    assert.equal(byId.get('cite')?.label, 'Zitieren')
    assert.equal(byId.get('cite')?.shortcut, undefined)
    assert.equal(byId.get('ask-agent')?.label, 'Agenten fragen')
    assert.equal(byId.get('cut')?.label, 'Ausschneiden')
    assert.equal(byId.get('copy')?.label, 'Kopieren')
    assert.equal(byId.get('jump-def')?.reason, 'Kein Label, Zitat, Datei oder Makro unter dem Cursor')
    assert.equal(byId.get('jump-pdf')?.reason, 'Noch kein kompiliertes PDF')

    // Empty selection gives localized 'Nothing selected' reason
    const emptyState = activeState.update({ selection: { anchor: 0, head: 0 } }).state
    const emptyItems = buildEditorContextMenuItems({ state: emptyState } as unknown as EditorView, 0)
    const emptyById = new Map(
      emptyItems.filter((i): i is ActionItem => i.kind !== 'separator' && Boolean(i.id)).map((i) => [i.id!, i])
    )
    assert.equal(emptyById.get('cut')?.reason, 'Nichts ausgewählt')
    assert.equal(emptyById.get('copy')?.reason, 'Nichts ausgewählt')
  } finally {
    setUiLocale(null)
    ;(globalThis as { document?: unknown }).document = prevDoc
  }
})

test('mousedown observer clears pointerDown and detaches window listeners on pointercancel and blur', () => {
  const prevWin = (globalThis as { window?: unknown }).window
  const winListeners = new Map<string, Set<EventListener>>()
  const mockWin = {
    addEventListener(type: string, fn: EventListener) {
      let set = winListeners.get(type)
      if (!set) winListeners.set(type, (set = new Set()))
      set.add(fn)
    },
    removeEventListener(type: string, fn: EventListener) {
      winListeners.get(type)?.delete(fn)
    }
  }
  ;(globalThis as { window?: unknown }).window = mockWin

  try {
    let state = EditorState.create({
      doc: 'Hello world',
      selection: { anchor: 0, head: 5 },
      extensions: [selectionActionsExtension()]
    })
    state = state.update({ effects: setPillGate.of({ focused: true }) }).state

    const view = {
      get state() {
        return state
      },
      dom: { isConnected: true },
      dispatch(spec: TransactionSpec) {
        state = state.update(spec).state
      }
    } as unknown as EditorView

    // Trigger mousedown -> pointerDown becomes true, window gets mouseup/pointercancel/blur
    handlePillMouseDown(view)
    assert.equal(state.field(pillField).pointerDown, true)
    assert.equal(winListeners.get('mouseup')?.size, 1)
    assert.equal(winListeners.get('pointercancel')?.size, 1)
    assert.equal(winListeners.get('blur')?.size, 1)

    // Fire pointercancel -> pointerDown resets to false and all 3 listeners are removed
    for (const fn of [...(winListeners.get('pointercancel') ?? [])]) fn({} as Event)
    assert.equal(state.field(pillField).pointerDown, false)
    assert.equal(winListeners.get('mouseup')?.size, 0)
    assert.equal(winListeners.get('pointercancel')?.size, 0)
    assert.equal(winListeners.get('blur')?.size, 0)

    // Fire mousedown again, then window.blur -> pointerDown resets to false and all 3 listeners are removed
    handlePillMouseDown(view)
    assert.equal(state.field(pillField).pointerDown, true)
    for (const fn of [...(winListeners.get('blur') ?? [])]) fn({} as Event)
    assert.equal(state.field(pillField).pointerDown, false)
    assert.equal(winListeners.get('mouseup')?.size, 0)
    assert.equal(winListeners.get('pointercancel')?.size, 0)
    assert.equal(winListeners.get('blur')?.size, 0)
  } finally {
    ;(globalThis as { window?: unknown }).window = prevWin
  }
})

test('context menu offers smart-convert for selected table/URL in .tex files and omits it in .bib files or on BibTeX', () => {
  setUiLocale('en')
  const tableDoc = 'Model,Acc\nOurs,95.2\nBase,89.0'
  const invoked: Array<{ from: number; to: number; text: string }> = []

  const texState = EditorState.create({
    doc: tableDoc,
    selection: { anchor: 0, head: tableDoc.length },
    extensions: [
      selectionActionsExtension({
        isTexFile: () => true,
        onSmartConvertSelection: (_view, from, to, text) => {
          invoked.push({ from, to, text })
        }
      })
    ]
  })
  const texView = { state: texState } as unknown as EditorView
  const texItems = buildEditorContextMenuItems(texView, 0)
  const convertItem = texItems.find((i) => !('kind' in i && i.kind === 'separator') && 'id' in i && i.id === 'smart-convert')
  assert.ok(convertItem && 'onSelect' in convertItem, 'smart-convert item should appear for CSV selection in .tex file')
  assert.ok('label' in convertItem && convertItem.label.includes('booktabs'))
  convertItem.onSelect()
  assert.equal(invoked.length, 1)
  assert.equal(invoked[0].text, tableDoc)

  // Non-.tex file (e.g. references.bib) must NEVER offer smart-convert
  const bibState = EditorState.create({
    doc: tableDoc,
    selection: { anchor: 0, head: tableDoc.length },
    extensions: [
      selectionActionsExtension({
        isTexFile: () => false,
        onSmartConvertSelection: () => {
          throw new Error('must not be offered in .bib')
        }
      })
    ]
  })
  const bibItems = buildEditorContextMenuItems({ state: bibState } as unknown as EditorView, 0)
  assert.equal(
    bibItems.some((i) => 'id' in i && i.id === 'smart-convert'),
    false,
    'smart-convert must not appear in .bib files'
  )

  // BibTeX text selected inside a .tex file must also NOT offer smart-convert
  const bibtexDoc = '@article{a2025,\n  title = {A, B},\n  author = {Doe, Jane},\n  year = {2025}\n}'
  const bibtexInTexState = EditorState.create({
    doc: bibtexDoc,
    selection: { anchor: 0, head: bibtexDoc.length },
    extensions: [
      selectionActionsExtension({
        isTexFile: () => true,
        onSmartConvertSelection: () => {}
      })
    ]
  })
  const bibtexInTexItems = buildEditorContextMenuItems({ state: bibtexInTexState } as unknown as EditorView, 0)
  assert.equal(
    bibtexInTexItems.some((i) => 'id' in i && i.id === 'smart-convert'),
    false,
    'BibTeX selection must not trigger smart-convert'
  )
})

test('context menu includes Toggle comment, Indent/Outdent, Re-indent, Wrap in environment, and contextual Align table', () => {
  const tableDoc = '\\begin{tabular}{ll}\n  A & B \\\\\n  Longer & C \\\\\n\\end{tabular}'
  const posInTable = tableDoc.indexOf('Longer')
  const state = EditorState.create({
    doc: tableDoc,
    selection: { anchor: posInTable },
    extensions: [selectionActionsExtension({ isTexFile: () => true })]
  })
  const items = buildEditorContextMenuItems({ state } as unknown as EditorView, posInTable)
  const ids = new Set(items.filter((i): i is Extract<typeof i, { id: string }> => 'id' in i).map((i) => i.id))
  assert.equal(ids.has('toggle-comment'), true)
  assert.equal(ids.has('indent-more'), true)
  assert.equal(ids.has('indent-less'), true)
  assert.equal(ids.has('reindent-selection'), true)
  assert.equal(ids.has('wrap-environment'), true)
  assert.equal(ids.has('align-table'), true)

  // Outside a table, align-table stays out of the menu while comment & indent remain
  const plainState = EditorState.create({
    doc: 'Hello world',
    selection: { anchor: 2 },
    extensions: [selectionActionsExtension({ isTexFile: () => true })]
  })
  const plainItems = buildEditorContextMenuItems({ state: plainState } as unknown as EditorView, 2)
  const plainIds = new Set(plainItems.filter((i): i is Extract<typeof i, { id: string }> => 'id' in i).map((i) => i.id))
  assert.equal(plainIds.has('toggle-comment'), true)
  assert.equal(plainIds.has('align-table'), false)
})
