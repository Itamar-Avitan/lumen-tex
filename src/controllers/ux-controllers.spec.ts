import assert from 'node:assert/strict'
import { test } from 'node:test'
import { EditorState } from '@codemirror/state'
import type { EditorView } from '@codemirror/view'
import { isMacPlatform } from '../shortcuts'
import { setUiLocale } from '../i18n/index'
import { createEditorState } from '../editor/setup'
import { createKeyboardController, buildPaletteActions, type CommandsDeps } from './commands'
import { computeWordStats, fetchPdfFromWorker, uploadLargeText } from './editor-wiring'
import { createFileSessionController, type FileSessionStorage } from './file-session'
import {
  applyEditorZoom,
  applyPersistedUiState,
  applyTypography,
  bindEditorWheelZoom,
  bindHostLifecycleListeners,
  clampEditorZoom,
  createSplitLayoutController,
  hydrateEditorZoomFromStorage,
  hydrateProjectSessionFromStorage,
  readEditorModePref,
  readEditorZoomPref,
  readSmartIndentPref,
  stepEditorZoom,
  writeEditorModePref,
  writeEditorZoomPref,
  writeProjectSession,
  writeSmartIndentPref
} from './layout'
import { createReviewWiringController } from './review-wiring'

type Listener = (ev: Record<string, unknown>) => void

class MockNode {
  parentElement: MockEl | null = null
  childNodes: MockNode[] = []
  textContentValue = ''
  get textContent(): string {
    return this.childNodes.length === 0 ? this.textContentValue : this.childNodes.map((c) => c.textContent).join('')
  }
  set textContent(v: string) {
    this.childNodes = []
    this.textContentValue = String(v ?? '')
  }
  contains(other: unknown): boolean {
    if (other === this) return true
    if (!(other instanceof MockNode)) return false
    return this.childNodes.some((c) => c.contains(other))
  }
  remove(): void {
    if (!this.parentElement) return
    const idx = this.parentElement.childNodes.indexOf(this)
    if (idx >= 0) this.parentElement.childNodes.splice(idx, 1)
    this.parentElement = null
  }
}

class MockClassList {
  private set = new Set<string>()
  constructor(private el: MockEl) {}
  add(...names: string[]): void {
    for (const n of names) if (n) this.set.add(n)
    this.el._className = [...this.set].join(' ')
  }
  remove(...names: string[]): void {
    for (const n of names) this.set.delete(n)
    this.el._className = [...this.set].join(' ')
  }
  toggle(name: string, force?: boolean): boolean {
    const has = this.set.has(name)
    const next = force !== undefined ? force : !has
    if (next) this.set.add(name)
    else this.set.delete(name)
    this.el._className = [...this.set].join(' ')
    return next
  }
  contains(name: string): boolean {
    return this.set.has(name)
  }
  _replace(v: string): void {
    this.set = new Set(v.split(/\s+/).filter(Boolean))
  }
}

class MockEl extends MockNode {
  tagName: string
  attrs = new Map<string, string>()
  dataset: Record<string, string> = {}
  style: Record<string, string> & {
    setProperty(k: string, v: string): void
    removeProperty(k: string): void
  } = Object.assign({} as Record<string, string>, {
    setProperty(this: Record<string, string>, k: string, v: string) {
      this[k] = v
    },
    removeProperty(this: Record<string, string>, k: string) {
      delete this[k]
    }
  })
  classList = new MockClassList(this)
  _className = ''
  hidden = false
  disabled = false
  checked = false
  value = ''
  type = ''
  tabIndex = -1
  clientWidth = 0
  clientHeight = 0
  listeners = new Map<string, Listener[]>()
  ownerDoc: MockDoc

  constructor(tagName: string, ownerDoc: MockDoc) {
    super()
    this.tagName = tagName.toUpperCase()
    this.ownerDoc = ownerDoc
  }
  get className(): string {
    return this._className
  }
  set className(v: string) {
    this._className = v
    this.classList._replace(v)
  }
  get children(): MockEl[] {
    return this.childNodes.filter((c): c is MockEl => c instanceof MockEl)
  }
  get childElementCount(): number {
    return this.children.length
  }
  get isConnected(): boolean {
    let cur: MockNode | null = this
    while (cur) {
      if (cur === this.ownerDoc.documentElement) return true
      cur = cur.parentElement
    }
    return false
  }
  setAttribute(k: string, v: string): void {
    this.attrs.set(k, String(v))
    if (k === 'tabindex') this.tabIndex = Number(v)
  }
  getAttribute(k: string): string | null {
    return this.attrs.get(k) ?? null
  }
  hasAttribute(k: string): boolean {
    return this.attrs.has(k)
  }
  removeAttribute(k: string): void {
    this.attrs.delete(k)
  }
  append(...nodes: Array<MockNode | string>): void {
    for (const n of nodes) {
      const node = typeof n === 'string' ? this.ownerDoc.createTextNode(n) : n
      node.remove()
      node.parentElement = this
      this.childNodes.push(node)
    }
  }
  replaceChildren(...nodes: Array<MockNode | string>): void {
    for (const c of [...this.childNodes]) c.parentElement = null
    this.childNodes = []
    this.append(...nodes)
  }
  addEventListener(type: string, fn: Listener): void {
    const arr = this.listeners.get(type) ?? []
    arr.push(fn)
    this.listeners.set(type, arr)
  }
  removeEventListener(type: string, fn: Listener): void {
    const arr = this.listeners.get(type)
    if (!arr) return
    const idx = arr.indexOf(fn)
    if (idx >= 0) arr.splice(idx, 1)
  }
  dispatchEvent(ev: Record<string, unknown>): boolean {
    const event = {
      ...ev,
      target: ev.target ?? this,
      defaultPrevented: false,
      preventDefault() {
        this.defaultPrevented = true
      },
      stopPropagation() {}
    }
    for (const fn of [...(this.listeners.get(String(ev.type)) ?? [])]) fn(event)
    return !event.defaultPrevented
  }
  focus(): void {
    this.ownerDoc.activeElement = this
  }
  select(): void {}
  getBoundingClientRect() {
    return { left: 0, top: 0, right: this.clientWidth || 1000, bottom: this.clientHeight || 700, width: this.clientWidth || 1000, height: this.clientHeight || 700 }
  }
  closest(sel: string): MockEl | null {
    let cur: MockEl | null = this
    while (cur) {
      if (sel === '[hidden]' && cur.hidden) return cur
      if (sel.startsWith('.') && cur.classList.contains(sel.slice(1))) return cur
      if (sel === '[aria-modal="true"]' && cur.getAttribute('aria-modal') === 'true') return cur
      cur = cur.parentElement
    }
    return null
  }
  matchesSingle(part: string): boolean {
    if (part === '[aria-modal="true"]') return this.getAttribute('aria-modal') === 'true'
    if (part.startsWith('.')) return this.classList.contains(part.slice(1))
    return false
  }
  querySelectorAll(sel: string): MockEl[] {
    const parts = sel.split(',').map((s) => s.trim()).filter(Boolean)
    const out: MockEl[] = []
    const walk = (el: MockEl) => {
      for (const c of el.children) {
        if (parts.some((p) => c.matchesSingle(p))) out.push(c)
        walk(c)
      }
    }
    walk(this)
    return out
  }
  querySelector(sel: string): MockEl | null {
    return this.querySelectorAll(sel)[0] ?? null
  }
}

class MockDoc {
  documentElement: MockEl
  body: MockEl
  activeElement: MockEl | null = null
  visibilityState: 'visible' | 'hidden' = 'visible'
  listeners = new Map<string, Listener[]>()
  constructor() {
    this.documentElement = new MockEl('html', this)
    this.body = new MockEl('body', this)
    this.documentElement.append(this.body)
  }
  createElement(tag: string): MockEl {
    return new MockEl(tag, this)
  }
  createElementNS(_ns: string, tag: string): MockEl {
    return new MockEl(tag, this)
  }
  createTextNode(text: string): MockNode {
    const n = new MockNode()
    n.textContentValue = text
    return n
  }
  querySelectorAll(sel: string): MockEl[] {
    return this.documentElement.querySelectorAll(sel)
  }
  addEventListener(type: string, fn: Listener): void {
    const arr = this.listeners.get(type) ?? []
    arr.push(fn)
    this.listeners.set(type, arr)
  }
  removeEventListener(type: string, fn: Listener): void {
    const arr = this.listeners.get(type)
    if (!arr) return
    const idx = arr.indexOf(fn)
    if (idx >= 0) arr.splice(idx, 1)
  }
  dispatchEvent(ev: Record<string, unknown>): void {
    for (const fn of [...(this.listeners.get(String(ev.type)) ?? [])]) fn(ev)
  }
}

function withEnv(
  fn: (ctx: {
    doc: MockDoc
    win: Record<string, unknown> & {
      innerWidth: number
      dispatchKey(ev: Record<string, unknown>): { defaultPrevented: boolean }
      dispatch(type: string, ev?: Record<string, unknown>): void
    }
  }) => Promise<void> | void
) {
  return async () => {
    const g = globalThis as Record<string, unknown>
    const prevDoc = g.document
    const prevWin = g.window
    const prevEl = g.HTMLElement
    const prevNode = g.Node
    const prevRaf = g.requestAnimationFrame
    const prevOrca = g.orca

    const doc = new MockDoc()
    const winListeners = new Map<string, Array<{ fn: Listener; capture: boolean }>>()
    const win = {
      innerWidth: 1280,
      innerHeight: 800,
      setTimeout: globalThis.setTimeout.bind(globalThis),
      clearTimeout: globalThis.clearTimeout.bind(globalThis),
      addEventListener(type: string, fn: Listener, capture = false) {
        const arr = winListeners.get(type) ?? []
        arr.push({ fn, capture: Boolean(capture) })
        winListeners.set(type, arr)
      },
      removeEventListener(type: string, fn: Listener, capture = false) {
        const arr = winListeners.get(type)
        if (!arr) return
        const idx = arr.findIndex((x) => x.fn === fn && x.capture === Boolean(capture))
        if (idx >= 0) arr.splice(idx, 1)
      },
      dispatch(type: string, ev: Record<string, unknown> = {}) {
        for (const entry of [...(winListeners.get(type) ?? [])]) {
          entry.fn({ type, ...ev })
        }
      },
      dispatchKey(ev: Record<string, unknown>) {
        const event = {
          type: 'keydown',
          key: '',
          code: '',
          metaKey: false,
          ctrlKey: false,
          shiftKey: false,
          altKey: false,
          target: doc.body,
          defaultPrevented: false,
          preventDefault() {
            this.defaultPrevented = true
          },
          stopPropagation() {},
          ...ev
        }
        const listeners = winListeners.get('keydown') ?? []
        for (const entry of listeners.filter((x) => x.capture)) entry.fn(event)
        for (const entry of listeners.filter((x) => !x.capture)) entry.fn(event)
        return event
      }
    }

    g.document = doc
    g.window = win
    g.HTMLElement = MockEl
    g.Node = MockNode
    g.requestAnimationFrame = (cb: () => void) => {
      cb()
      return 1
    }

    try {
      await fn({ doc, win })
    } finally {
      g.document = prevDoc
      g.window = prevWin
      g.HTMLElement = prevEl
      g.Node = prevNode
      g.requestAnimationFrame = prevRaf
      g.orca = prevOrca
    }
  }
}

test(
  'UX-2 & ADD-4: createKeyboardController blocks global shortcuts behind visible modal, prevents Mod-S save, and exits Focus Mode on Escape',
  withEnv(({ doc, win }) => {
    setUiLocale('en')
    let compiled = 0
    let saved = 0
    let paletteOpened = 0
    let focusToggled = 0
    let focusExited = 0
    let steppedIssue = 0
    let focusActive = false

    const pdfSlot = doc.createElement('div')
    const deps: CommandsDeps = {
      compileNow: async () => { compiled += 1 },
      syncForward: async () => {},
      togglePdf: () => {},
      toggleSidebar: () => {},
      openOutlineTab: () => {},
      toggleFocusMode: () => { focusToggled += 1 },
      isFocusModeActive: () => focusActive,
      exitFocusMode: () => {
        focusActive = false
        focusExited += 1
      },
      toggleSuggesting: () => {},
      toggleSpellcheck: () => {},
      setPdf2Up: () => {},
      isPdf2Up: () => false,
      setPdfFitPage: () => {},
      openTemplateModal: () => {},
      openBundleModal: () => {},
      openPalette: () => { paletteOpened += 1 },
      openShortcutsModal: () => {},
      openDiagnosticsDrawer: () => {},
      stepIssue: () => { steppedIssue += 1; return null },
      openReviewRail: () => {},
      openReviewComposer: () => {},
      stepReviewItem: () => false,
      acceptNextTracked: () => false,
      rejectNextTracked: () => false,
      jumpToNextAgentEdit: async () => false,
      acceptAllAgentEdits: async () => {},
      openAskAgentForSelection: () => {},
      openCollabWizard: async () => {},
      refreshCollabStatus: async () => {},
      openIgnoreModal: async () => {},
      runPreflight: async () => {},
      pickFromZotero: async () => {},
      openBeamerPresenter: async () => {},
      runFormatAction: () => {},
      saveActiveFile: async () => { saved += 1 },
      getPdfPane: () => null,
      getPdfSlotEl: () => pdfSlot as unknown as HTMLElement,
      getActiveView: () => ({} as EditorView),
      showToast: () => {}
    }

    const dispose = createKeyboardController(deps)
    const isMac = isMacPlatform()
    const mod = isMac ? { metaKey: true, ctrlKey: false } : { metaKey: false, ctrlKey: true }

    // Mount visible modal
    const modal = doc.createElement('div')
    modal.setAttribute('aria-modal', 'true')
    doc.body.append(modal)

    win.dispatchKey({ key: 'Enter', code: 'Enter', ...mod })
    win.dispatchKey({ key: 'P', code: 'KeyP', ...mod, shiftKey: true })
    win.dispatchKey({ key: 'F8', code: 'F8' })
    win.dispatchKey({ key: 'F', code: 'KeyF', altKey: true, shiftKey: true })
    const saveEv = win.dispatchKey({ key: 's', code: 'KeyS', ...mod })
    assert.equal(compiled, 0, 'compile blocked behind modal')
    assert.equal(paletteOpened, 0, 'palette blocked behind modal')
    assert.equal(steppedIssue, 0, 'F8 blocked behind modal')
    assert.equal(focusToggled, 0, 'focus mode blocked behind modal')
    assert.equal(saved, 0, 'save not triggered behind modal')
    assert.equal(saveEv.defaultPrevented, true, 'browser Ctrl/Cmd+S page-save prevented behind modal')

    // Escape in Focus Mode must NOT exit while modal is visible
    focusActive = true
    win.dispatchKey({ key: 'Escape', code: 'Escape' })
    assert.equal(focusExited, 0, 'Escape does not exit Focus Mode while modal is visible')

    // Hide modal -> Escape exits Focus Mode and shortcuts work again
    modal.hidden = true
    win.dispatchKey({ key: 'Escape', code: 'Escape' })
    assert.equal(focusExited, 1, 'Escape exits Focus Mode when no modal/popup is open')

    win.dispatchKey({ key: 'Enter', code: 'Enter', ...mod })
    win.dispatchKey({ key: 'P', code: 'KeyP', ...mod, shiftKey: true })
    win.dispatchKey({ key: 'F8', code: 'F8' })
    win.dispatchKey({ key: 's', code: 'KeyS', ...mod })
    assert.equal(compiled, 1, 'compile fires once modal is closed')
    assert.equal(paletteOpened, 1, 'palette fires once modal is closed')
    assert.equal(steppedIssue, 1, 'F8 fires once modal is closed')
    assert.equal(saved, 1, 'Mod-S fires once modal is closed')

    dispose()
  })
)

test(
  'UX-3 & UX-10: createSplitLayoutController supports keyboard resize, dblclick 50/50 reset, blur drag stop, and narrow stacking',
  withEnv(({ doc, win }) => {
    setUiLocale('en')
    const appEl = doc.createElement('div')
    const workbenchEl = doc.createElement('div')
    workbenchEl.clientWidth = 1000
    const editorPaneEl = doc.createElement('div')
    const pdfSlotEl = doc.createElement('div')
    const dividerEl = doc.createElement('div')
    doc.body.append(appEl, workbenchEl, editorPaneEl, dividerEl, pdfSlotEl)

    const ctrl = createSplitLayoutController({
      appEl: appEl as unknown as HTMLElement,
      workbenchEl: workbenchEl as unknown as HTMLElement,
      editorPaneEl: editorPaneEl as unknown as HTMLElement,
      pdfSlotEl: pdfSlotEl as unknown as HTMLElement,
      dividerEl: dividerEl as unknown as HTMLElement,
      getPdfPane: () => null
    })

    assert.equal(dividerEl.tabIndex, 0)
    assert.equal(dividerEl.getAttribute('aria-valuemin'), '22')
    assert.equal(dividerEl.getAttribute('aria-valuemax'), '78')
    assert.equal(dividerEl.getAttribute('aria-valuenow'), '50')

    // Keyboard resize & Home / End / dblclick reset
    dividerEl.dispatchEvent({ type: 'keydown', key: 'ArrowRight' })
    assert.ok(ctrl.getSplitRatio() > 0.5)
    dividerEl.dispatchEvent({ type: 'keydown', key: 'Home' })
    assert.equal(ctrl.getSplitRatio(), 0.22)
    dividerEl.dispatchEvent({ type: 'keydown', key: 'End' })
    assert.equal(ctrl.getSplitRatio(), 0.78)
    dividerEl.dispatchEvent({ type: 'dblclick' })
    assert.equal(ctrl.getSplitRatio(), 0.5)

    // Pointer drag + window blur cleanup
    dividerEl.dispatchEvent({ type: 'pointerdown', button: 0, pointerId: 1 })
    assert.equal(dividerEl.classList.contains('is-dragging'), true)
    assert.equal(doc.body.classList.contains('lt-resizing'), true)
    win.dispatch('blur')
    assert.equal(dividerEl.classList.contains('is-dragging'), false, 'blur cancels drag class')
    assert.equal(doc.body.classList.contains('lt-resizing'), false, 'blur clears body resizing class')

    // Narrow layout when workbench width drops below 430px (e.g. sidebar + drawer open at 760px)
    workbenchEl.clientWidth = 310
    workbenchEl.clientHeight = 600
    win.dispatch('resize')
    assert.equal(workbenchEl.classList.contains('is-narrow'), true)
    assert.equal(dividerEl.getAttribute('aria-orientation'), 'horizontal')
    dividerEl.dispatchEvent({ type: 'keydown', key: 'ArrowDown' })
    assert.match(editorPaneEl.style.flex, /^0 0 /, 'narrow stacked mode applies vertical splitRatio to editorPaneEl.style.flex')

    ctrl.destroy()
  })
)

test(
  'UX-1 & UX-4: ReviewWiring appends ReviewDrawer without detaching DiagnosticsDrawer and opens MergeModal on diverged/dirtyOverlap pull',
  withEnv(async ({ doc }) => {
    setUiLocale('en')
    const g = globalThis as Record<string, unknown>
    const requests: string[] = []
    let pullResponse: Record<string, unknown> = {
      ok: false,
      diverged: true,
      message: 'Local and remote diverged',
      status: {
        projectDir: '/paper',
        isRemoteWorkspace: false,
        isGitRepo: true,
        branch: 'main',
        head: 'abc',
        detected: 'overleaf',
        effective: 'overleaf',
        override: 'auto',
        provider: null,
        readiness: 'ready',
        reason: 'Overleaf',
        inMerge: false,
        capabilities: ['sync'],
        remotes: [],
        overleaf: null,
        review: { layout: 'v2', sharing: 'private', tracked: false, uncommitted: 0 },
        outbox: { pending: 0, needsPush: 0, failed: 0 },
        setup: [],
        checkedAt: Date.now()
      }
    }

    g.orca = {
      plugin: {
        async request(name: string) {
          requests.push(name)
          if (name === 'collab.pull') return pullResponse
          if (name === 'collab.mergePreview') {
            return {
              isGitRepo: true,
              branch: 'main',
              remote: 'overleaf',
              remoteBranch: 'master',
              ahead: 1,
              behind: 1,
              localChangedFiles: [],
              remoteChangedFiles: [],
              dirtyFiles: [],
              dirtyOverlap: [],
              inMerge: false
            }
          }
          if (name === 'collab.pushPreflight') {
            return {
              preflightId: 'pf-1',
              expiresAt: Date.now() + 60_000,
              target: { remote: 'overleaf', branch: 'master', kind: 'overleaf' },
              commits: 1,
              behind: 0,
              risk: 'low',
              reasons: [],
              files: [],
              affectedExternalThreads: []
            }
          }
          if (name === 'collab.push') {
            throw new Error('401 unauthorized token')
          }
          return {}
        }
      }
    }

    const drawerSlotEl = doc.createElement('div')
    const railSlotEl = doc.createElement('div')
    const diagEl = doc.createElement('section')
    drawerSlotEl.append(diagEl)
    doc.body.append(drawerSlotEl, railSlotEl)

    const drawerEvents: boolean[] = []
    const toasts: Array<{ message: string; variant?: string; hasAction: boolean }> = []
    const pvState = createEditorState({
      text: '\\documentclass{article}\n\\begin{document}\nHi\n\\end{document}\n',
      readOnly: false,
      mode: 'code',
      boundaries: false,
      onUpdate: () => {}
    })
    const pv = { state: pvState, dispatch: () => {} } as unknown as EditorView

    const wiring = createReviewWiringController({
      drawerSlotEl: drawerSlotEl as unknown as HTMLElement,
      railSlotEl: railSlotEl as unknown as HTMLElement,
      getSessionId: () => 's1',
      getLoc: () => ({ sessionId: 's1', projectDir: '/paper' }),
      getProjectDir: () => '/paper',
      getPrimaryRel: () => 'main.tex',
      getActiveRel: () => 'main.tex',
      getAuthorName: () => 'Author',
      getPrimaryView: () => pv,
      getSecondaryView: () => null,
      getActiveView: () => pv,
      getFileText: () => pv.state.doc.toString(),
      isTexFile: () => true,
      setSuggestingMode: () => {},
      getVenueName: () => undefined,
      jumpToProjectLocation: async () => {},
      reloadOpenFilesAfterSync: async () => {},
      compileNow: async () => {},
      showVisualDiffPdfBytes: async () => {},
      showToast: (message, variant, opts) => {
        toasts.push({ message, variant, hasAction: Boolean(opts?.actionLabel) })
      },
      onDrawerOpenChanged: (open) => drawerEvents.push(open)
    })

    // UX-1: ensureReviewDrawer preserves sibling diagnostics element in drawerSlotEl
    wiring.openReviewDrawer('overleaf')
    assert.equal(diagEl.parentElement, drawerSlotEl, 'diagnostics element must remain attached in drawerSlotEl')
    assert.equal(drawerSlotEl.children.length, 2, 'drawerSlotEl holds both diagnosticsDrawer and reviewDrawer')
    assert.deepEqual(drawerEvents, [true])

    // UX-4: diverged pull automatically opens MergeModal
    await wiring.pullCollabRemote('ff-only')
    assert.ok(requests.includes('collab.mergePreview'), 'diverged pull opens MergeModal and loads merge preview')
    const mergeDialog = doc.body.querySelector('.lt-merge-dialog')
    assert.ok(mergeDialog && !mergeDialog.hidden)

    // UX-4: dirtyOverlap pull also opens MergeModal
    pullResponse = { ...pullResponse, diverged: false, dirtyOverlap: ['main.tex'], message: 'Dirty overlap' }
    await wiring.pullCollabRemote('ff-only')
    assert.equal(requests.filter((r) => r === 'collab.mergePreview').length, 2)

    // UX-4: push auth failure returns authError & surfaces Open Setup toast action without unhandled rejection
    const pushRes = await wiring.executeCollabPush('pf-1', false)
    assert.equal(pushRes.ok, false)
    assert.equal(pushRes.authError, true)
    assert.ok(toasts.some((t) => t.variant === 'error' && t.hasAction), '401 error shows toast with Open Setup CTA')

    wiring.destroy()
  })
)

test(
  'UX-8: bindHostLifecycleListeners emits onVisibilityChange and onWindowFocusOrVisible',
  withEnv(({ doc, win }) => {
    let visEvents: boolean[] = []
    let focusRefreshCount = 0
    const dispose = bindHostLifecycleListeners({
      onTheme: () => {},
      onSettingsChanged: () => {},
      onReviewChanged: () => {},
      onVisibilityChange: (v) => visEvents.push(v),
      onWindowFocusOrVisible: () => {
        focusRefreshCount += 1
      },
      onLocaleRefreshed: () => {}
    })

    doc.visibilityState = 'hidden'
    doc.dispatchEvent({ type: 'visibilitychange' })
    doc.visibilityState = 'visible'
    doc.dispatchEvent({ type: 'visibilitychange' })
    win.dispatch('focus')

    assert.deepEqual(visEvents, [false, true])
    assert.equal(focusRefreshCount, 2)
    dispose()
  })
)

test('L6: fetchPdfFromWorker pipelines latex.chunk concurrently and uploadLargeText pipelines latex.text', async () => {
  const g = globalThis as Record<string, unknown>
  const prevOrca = g.orca
  let inFlight = 0
  let maxInFlight = 0
  const uploadedParts: Array<{ index: number; part: string }> = []
  const chunkPayloads = ['AAAA', 'BBBB', 'CCCC', 'DDDD', 'EEEE', 'FFFF'].map((s) =>
    Buffer.from(s, 'utf8').toString('base64')
  )

  g.orca = {
    plugin: {
      async request(name: string, data: Record<string, unknown>) {
        if (name === 'latex.chunk') {
          inFlight += 1
          maxInFlight = Math.max(maxInFlight, inFlight)
          await new Promise((r) => setTimeout(r, 5))
          inFlight -= 1
          return { data: chunkPayloads[Number(data.index)] }
        }
        if (name === 'latex.text') {
          uploadedParts.push({ index: Number(data.index), part: String(data.part) })
          return { ok: true }
        }
        return {}
      }
    }
  }

  try {
    const bytes = await fetchPdfFromWorker('sess-1', 3, chunkPayloads.length)
    assert.ok(bytes)
    assert.equal(Buffer.from(bytes).toString('utf8'), 'AAAABBBBCCCCDDDDEEEEFFFF')
    assert.ok(maxInFlight > 1 && maxInFlight <= 4, `expected bounded concurrency 2..4, got ${maxInFlight}`)

    const bigText = 'x'.repeat(55_000)
    const up = await uploadLargeText(bigText)
    assert.ok(up.textId)
    assert.equal(uploadedParts.length, 3)
  } finally {
    g.orca = prevOrca
  }
})

test('L2: fileSession.noteLocalEdit skips getText on secondary edits when length differs and computeWordStats counts lines accurately', () => {
  const storeMap = new Map<string, unknown>()
  const storage: FileSessionStorage = {
    get: async (k) => storeMap.get(k),
    set: async (k, v) => { storeMap.set(k, v) },
    delete: async (k) => { storeMap.delete(k) },
    keys: async () => [...storeMap.keys()]
  }
  let getTextCalls = 0
  let dirtyUpdates = 0

  const secBase = 'hello world'
  let secState = EditorState.create({ doc: secBase })
  const primaryState = EditorState.create({ doc: 'primary' })
  let activeState = primaryState

  const ctrl = createFileSessionController({
    storage,
    readFile: async (_sid, rel) => ({ rel, text: secBase, sha256: 'sha1', size: secBase.length, mtimeMs: 1 }),
    writeFile: async (_sid, rel, text) => ({ ok: true, rel, sha256: 'sha2', size: text.length, mtimeMs: 2 }),
    createSecondaryState: ({ text }) => EditorState.create({ doc: text }),
    getViewState: () => activeState,
    setViewState: (s) => { activeState = s },
    focusView: () => {},
    applyMergedToActiveView: () => {},
    applyMergedToBackgroundState: (s) => s,
    flushPrimaryDocument: async () => {},
    onPrimaryChange: () => {},
    onDirtyChanged: () => { dirtyUpdates += 1 },
    onFileSwitched: () => {},
    onOverlaySyncNeeded: () => {},
    onAfterSecondarySave: async () => {},
    onToast: () => {},
    getEditableProjectRels: () => new Set(['main.tex', 'sec.tex']),
    messages: { fileMerged: (f) => f, fileMergeConflict: (f) => f, saveFailed: (f, d) => `${f}:${d}` },
    conflictMarker: '<<<<<<<',
    draftDebounceMs: 5000
  })

  ctrl.setLocation({ sessionId: 's1', projectDir: '/p', workspaceId: null, hostId: 'local', primaryRelPath: 'main.tex' })
  ctrl.setPrimaryState(primaryState)

  return ctrl.switchToFile('sec.tex').then(() => {
    dirtyUpdates = 0
    // Length differs from secBase.length -> marks dirty without calling getText()
    ctrl.noteLocalEdit('sec.tex', () => {
      getTextCalls += 1
      return 'hello world!'
    }, 12)
    ctrl.noteLocalEdit('sec.tex', () => {
      getTextCalls += 1
      return 'hello world!!'
    }, 13)
    assert.equal(getTextCalls, 0, 'docLength fast path avoids doc.toString() when length != baseText.length')
    assert.equal(dirtyUpdates, 1, 'onDirtyChanged only fires on dirty state transition')

    const stats = computeWordStats('alpha beta\n% comment ignored\ngamma', true)
    assert.deepEqual(stats, { words: 3, chars: 17, lines: 3 })
    ctrl.dispose()
  })
})

test(
  'layout persistence saves and restores editorMode, smartIndent, pdfVisible, splitRatio, and reviewOpen across tab switches',
  async () => {
    const lsStore = new Map<string, string>()
    const orcaStore = new Map<string, unknown>()
    const g = globalThis as Record<string, unknown>
    const prevLs = g.localStorage
    const prevOrca = g.orca
    g.localStorage = {
      getItem: (k: string) => lsStore.get(k) ?? null,
      setItem: (k: string, v: string) => { lsStore.set(k, v) },
      removeItem: (k: string) => { lsStore.delete(k) }
    }
    g.orca = {
      storage: {
        get: async (k: string) => orcaStore.get(k),
        set: async (k: string, v: unknown) => { orcaStore.set(k, v) }
      }
    }
    try {
      assert.equal(readEditorModePref(), 'visual')
      assert.equal(readSmartIndentPref(), true)
      writeEditorModePref('code')
      writeSmartIndentPref(false)
      assert.equal(readEditorModePref(), 'code')
      assert.equal(readSmartIndentPref(), false)

      const key = 'local:/tmp/paper'
      writeProjectSession(key, {
        editorMode: 'code',
        smartIndent: false,
        pdfVisible: false,
        splitRatio: 0.62,
        reviewOpen: true,
        sidebarOpen: true,
        primaryCursor: { anchor: 42, head: 50 },
        primaryScrollTop: 320,
        hasBuiltPdf: true,
        pdfPlace: { index: 3, fraction: 0.45, left: 0, zoom: 1.25 }
      })

      // Simulate isolated iframe reload with fresh empty localStorage, hydrating from orca.storage
      lsStore.clear()
      const hydrated = await hydrateProjectSessionFromStorage(key)
      assert.equal(hydrated.editorMode, 'code')
      assert.equal(hydrated.smartIndent, false)
      assert.equal(hydrated.pdfVisible, false)
      assert.equal(hydrated.splitRatio, 0.62)
      assert.equal(hydrated.reviewOpen, true)
      assert.equal(hydrated.sidebarOpen, true)
      assert.deepEqual(hydrated.primaryCursor, { anchor: 42, head: 50 })
      assert.equal(hydrated.primaryScrollTop, 320)
      assert.equal(hydrated.hasBuiltPdf, true)
      assert.deepEqual(hydrated.pdfPlace, { index: 3, fraction: 0.45, left: 0, zoom: 1.25 })

      // Verify applyPersistedUiState forwards all layout choices including pdfPlace & welcome suppression
      const applied: Record<string, unknown> = {}
      applyPersistedUiState({
        persisted: hydrated,
        fileSidebar: { setOpen: (v: boolean) => { applied.sidebarOpen = v } } as never,
        pane: {
          setReaderMode: () => {},
          setLayoutMode: () => {},
          setZoomMode: () => {},
          setSuppressWelcome: (v: boolean) => { applied.suppressWelcome = v },
          setPlace: (p: unknown) => { applied.pdfPlace = p }
        } as never,
        setSpellcheck: (v) => { applied.spellcheck = v },
        setSmartIndent: (v) => { applied.smartIndent = v },
        setEditorMode: (m) => { applied.editorMode = m },
        setPdfVisible: (v) => { applied.pdfVisible = v },
        setSplitRatio: (r) => { applied.splitRatio = r },
        setReviewOpen: (v) => { applied.reviewOpen = v }
      })
      assert.equal(applied.editorMode, 'code')
      assert.equal(applied.smartIndent, false)
      assert.equal(applied.pdfVisible, false)
      assert.equal(applied.splitRatio, 0.62)
      assert.equal(applied.reviewOpen, true)
      assert.equal(applied.sidebarOpen, true)
      assert.equal(applied.suppressWelcome, true)
      assert.deepEqual(applied.pdfPlace, { index: 3, fraction: 0.45, left: 0, zoom: 1.25 })
    } finally {
      g.localStorage = prevLs
      g.orca = prevOrca
    }
  }
)

test(
  'applyTypography honors Orca 8-32px fontSize range and converts pixel lineHeight to unitless ratio',
  withEnv(({ doc }) => {
    // Orca sends fontSize in [8, 32] and pixel lineHeight (0 = auto)
    applyTypography({ fontSize: 30, lineHeight: 45, fontFamily: '"JetBrains Mono", monospace' })
    assert.equal(doc.documentElement.style['--lt-font-size'], '30px')
    assert.equal(doc.documentElement.style['--lt-line-height'], '1.5')
    assert.equal(doc.documentElement.style['--lt-mono'], '"JetBrains Mono", monospace')

    // Low end of Orca's zoom range (8px) and auto lineHeight (0)
    applyTypography({ fontSize: 8, lineHeight: 0, fontFamily: '' })
    assert.equal(doc.documentElement.style['--lt-font-size'], '8px')
    assert.equal(doc.documentElement.style['--lt-line-height'], undefined)

    // Out-of-range fontSize clamps to [8, 32]; unitless ratio passes through clamped to [1.1, 2.4]
    applyTypography({ fontSize: 40, lineHeight: 1.75 })
    assert.equal(doc.documentElement.style['--lt-font-size'], '32px')
    assert.equal(doc.documentElement.style['--lt-line-height'], '1.75')

    applyTypography({ fontSize: 4, lineHeight: 20 })
    assert.equal(doc.documentElement.style['--lt-font-size'], '8px')
    assert.equal(doc.documentElement.style['--lt-line-height'], '2.4')
  })
)

test(
  'editor text zoom helpers scale CSS variable, persist across storage, step on ctrl+wheel/pinch, and expose palette actions',
  withEnv(async ({ doc }) => {
    const lsStore = new Map<string, string>()
    const orcaStore = new Map<string, unknown>()
    const g = globalThis as Record<string, unknown>
    const prevLs = g.localStorage
    g.localStorage = {
      getItem: (k: string) => lsStore.get(k) ?? null,
      setItem: (k: string, v: string) => { lsStore.set(k, v) },
      removeItem: (k: string) => { lsStore.delete(k) }
    }
    g.orca = {
      storage: {
        get: async (k: string) => orcaStore.get(k),
        set: async (k: string, v: unknown) => { orcaStore.set(k, v) }
      }
    }
    try {
      assert.equal(readEditorZoomPref(), 1)
      assert.equal(clampEditorZoom(0.1), 0.5)
      assert.equal(clampEditorZoom(9), 2.5)
      assert.equal(clampEditorZoom('bad'), 1)

      const up1 = stepEditorZoom(1, 1)
      assert.ok(up1 > 1, `stepEditorZoom(1, 1) should increase scale, got ${up1}`)
      const down1 = stepEditorZoom(1, -1)
      assert.ok(down1 < 1, `stepEditorZoom(1, -1) should decrease scale, got ${down1}`)

      applyEditorZoom(up1)
      assert.equal(doc.documentElement.style['--lt-editor-scale'], String(up1))
      applyEditorZoom(1)
      assert.equal(doc.documentElement.style['--lt-editor-scale'], undefined)

      writeEditorZoomPref(1.4)
      assert.equal(readEditorZoomPref(), 1.4)
      lsStore.clear()
      const hydrated = await hydrateEditorZoomFromStorage()
      assert.equal(hydrated, 1.4)

      // Wheel / trackpad pinch accumulation
      const target = doc.createElement('div')
      const steps: Array<1 | -1> = []
      const disposeWheel = bindEditorWheelZoom({
        targetEl: target as unknown as HTMLElement,
        onStep: (dir) => steps.push(dir)
      })

      // Plain wheel without ctrl/meta must not zoom or preventDefault
      assert.equal(target.dispatchEvent({ type: 'wheel', deltaY: -100, ctrlKey: false, metaKey: false }), true)
      assert.deepEqual(steps, [])

      // Small trackpad pinch deltas accumulate until threshold
      assert.equal(target.dispatchEvent({ type: 'wheel', deltaY: -6, ctrlKey: true, metaKey: false }), false)
      assert.equal(target.dispatchEvent({ type: 'wheel', deltaY: -6, ctrlKey: true, metaKey: false }), false)
      assert.deepEqual(steps, [])
      assert.equal(target.dispatchEvent({ type: 'wheel', deltaY: -8, ctrlKey: true, metaKey: false }), false)
      assert.deepEqual(steps, [1])

      // Discrete mouse Ctrl/Cmd+wheel steps immediately
      assert.equal(target.dispatchEvent({ type: 'wheel', deltaY: 100, ctrlKey: false, metaKey: true }), false)
      assert.deepEqual(steps, [1, -1])

      disposeWheel()
      target.dispatchEvent({ type: 'wheel', deltaY: -100, ctrlKey: true, metaKey: false })
      assert.deepEqual(steps, [1, -1])

      // Palette exposes zoom in / out / reset
      const paletteCalls: string[] = []
      const actions = buildPaletteActions({
        stepEditorZoom: (d: 1 | -1) => paletteCalls.push(`step:${d}`),
        resetEditorZoom: () => paletteCalls.push('reset')
      } as unknown as CommandsDeps)
      const zIn = actions.find((a) => a.id === 'editor-zoom-in')
      const zOut = actions.find((a) => a.id === 'editor-zoom-out')
      const zReset = actions.find((a) => a.id === 'editor-zoom-reset')
      assert.ok(zIn && zOut && zReset, 'palette must expose editor zoom actions')
      zIn.run()
      zOut.run()
      zReset.run()
      assert.deepEqual(paletteCalls, ['step:1', 'step:-1', 'reset'])
    } finally {
      g.localStorage = prevLs
    }
  })
)
