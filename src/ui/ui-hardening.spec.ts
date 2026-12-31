import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setUiLocale } from '../i18n/index'
import { createAskAgentModal } from './ask-agent'
import { createBeamerPresenter } from './beamer-presenter'
import { createBundleModal } from './bundle-modal'
import { createCiteModal } from './cite-modal'
import { createCollabBadge, formatBadgeSummary } from './collab-badge'
import { computeTabDisplayLabels, createFileTabs } from './file-tabs'
import { createCollabWizard } from './collab-wizard'
import { createDiagnosticsDrawer } from './diagnostics-drawer'
import { mountDialogFocusTrap } from './dialog-trap'
import { createFileSidebar } from './file-sidebar'
import { createIgnoreModal } from './ignore-modal'
import { createMergeModal } from './merge-modal'
import { createPalette } from './palette'
import { createPdfPane } from './pdf-pane'
import { createReviewDrawer } from './review-drawer'
import { createReviewRail } from './review-rail'
import { createShortcutsModal } from './shortcuts-modal'
import { createSshSetupModal, SSH_TOOL_CHECK_COMMAND } from './ssh-setup-modal'
import { createTemplateModal } from './template-modal'
import { createToolbar } from './toolbar'

class MockNode {
  parentElement: MockElement | null = null
  childNodes: MockNode[] = []
  textContentValue = ''
  nodeType = 1

  get isConnected(): boolean {
    let cur: MockNode | null = this
    while (cur) {
      if ((cur as unknown as { _isRoot?: boolean })._isRoot) return true
      cur = cur.parentElement
    }
    return false
  }

  get textContent(): string {
    if (this.childNodes.length === 0) return this.textContentValue
    return this.childNodes.map((c) => c.textContent).join('')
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
  constructor(private el: MockElement) {}
  add(...names: string[]): void {
    for (const n of names) if (n) this.set.add(n)
    this.el._syncClassName(Array.from(this.set).join(' '))
  }
  remove(...names: string[]): void {
    for (const n of names) this.set.delete(n)
    this.el._syncClassName(Array.from(this.set).join(' '))
  }
  toggle(name: string, force?: boolean): boolean {
    const has = this.set.has(name)
    const next = force !== undefined ? force : !has
    if (next) this.set.add(name)
    else this.set.delete(name)
    this.el._syncClassName(Array.from(this.set).join(' '))
    return next
  }
  contains(name: string): boolean {
    return this.set.has(name)
  }
  _replaceAll(cls: string): void {
    this.set = new Set(cls.split(/\s+/).filter(Boolean))
  }
}

type Listener = (e: Record<string, unknown>) => void

class MockElement extends MockNode {
  tagName: string
  attrs = new Map<string, string>()
  dataset: Record<string, string> = {}
  style: Record<string, string> & { setProperty(k: string, v: string): void } = Object.assign(
    {} as Record<string, string>,
    {
      setProperty(this: Record<string, string>, k: string, v: string) {
        this[k] = v
      }
    }
  )
  classList = new MockClassList(this)
  private _className = ''
  hidden = false
  disabled = false
  checked = false
  value = ''
  type = ''
  placeholder = ''
  title = ''
  tabIndex = 0
  rows = 0
  min = ''
  step = ''
  autocomplete = ''
  spellcheck = true
  listeners = new Map<string, Listener[]>()
  ownerDoc: MockDocument

  constructor(tagName: string, ownerDoc: MockDocument) {
    super()
    this.tagName = tagName.toUpperCase()
    this.ownerDoc = ownerDoc
    if (this.tagName === 'BUTTON' || this.tagName === 'INPUT' || this.tagName === 'SELECT' || this.tagName === 'TEXTAREA') {
      this.tabIndex = 0
    } else {
      this.tabIndex = -1
    }
  }

  _syncClassName(next: string): void {
    this._className = next
  }

  get className(): string {
    return this._className
  }

  set className(v: string) {
    this._className = v
    this.classList._replaceAll(v)
  }

  get childElementCount(): number {
    return this.childNodes.filter((c) => c instanceof MockElement).length
  }

  get children(): MockElement[] {
    return this.childNodes.filter((c): c is MockElement => c instanceof MockElement)
  }

  setAttribute(k: string, v: string): void {
    this.attrs.set(k, String(v))
    if (k === 'tabindex') this.tabIndex = Number(v)
    if (k === 'disabled') this.disabled = true
    if (k === 'hidden') this.hidden = true
  }

  getAttribute(k: string): string | null {
    if (k === 'disabled' && this.disabled) return ''
    if (k === 'hidden' && this.hidden) return ''
    return this.attrs.get(k) ?? null
  }

  hasAttribute(k: string): boolean {
    if (k === 'disabled') return this.disabled
    if (k === 'hidden') return this.hidden
    return this.attrs.has(k)
  }

  removeAttribute(k: string): void {
    this.attrs.delete(k)
    if (k === 'disabled') this.disabled = false
    if (k === 'hidden') this.hidden = false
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
    for (const fn of [...(this.listeners.get(String(ev.type)) ?? [])]) {
      fn(event)
    }
    return !event.defaultPrevented
  }

  click(): void {
    if (this.disabled) return
    this.dispatchEvent({ type: 'click' })
  }

  focus(): void {
    this.ownerDoc.activeElement = this
  }

  select(): void {}
  setSelectionRange(): void {}
  scrollIntoView(): void {}

  getBoundingClientRect() {
    return { left: 100, top: 20, right: 200, bottom: 46, width: 100, height: 26 }
  }

  closest(sel: string): MockElement | null {
    const cls = sel.startsWith('.') ? sel.slice(1) : null
    let cur: MockElement | null = this
    while (cur) {
      if (cls && cur.classList.contains(cls)) return cur
      if (sel === '[aria-modal="true"]' && cur.getAttribute('aria-modal') === 'true') return cur
      cur = cur.parentElement
    }
    return null
  }

  matchesSelector(sel: string): boolean {
    for (const rawPart of sel.split(',').map((s) => s.trim())) {
      if (!rawPart) continue
      const tokens = rawPart.split(/\s+/).filter(Boolean)
      const leaf = tokens[tokens.length - 1]
      if (!this.matchesSingle(leaf)) continue
      if (tokens.length === 1) return true
      let cur = this.parentElement
      let idx = tokens.length - 2
      while (cur && idx >= 0) {
        if (cur.matchesSingle(tokens[idx])) idx -= 1
        cur = cur.parentElement
      }
      if (idx < 0) return true
    }
    return false
  }

  matchesSingle(part: string): boolean {
    if (part.startsWith('.')) {
      return this.classList.contains(part.slice(1))
    }
    if (part === '[aria-modal="true"]') {
      return this.getAttribute('aria-modal') === 'true'
    }
    if (part === '[role="radio"]') {
      return this.getAttribute('role') === 'radio'
    }
    if (part === '[role="radiogroup"]') {
      return this.getAttribute('role') === 'radiogroup'
    }
    if (part === 'button:not([disabled])') {
      return this.tagName === 'BUTTON' && !this.disabled
    }
    if (part === 'input:not([disabled]):not([type="hidden"])') {
      return this.tagName === 'INPUT' && !this.disabled && this.type !== 'hidden'
    }
    if (part === 'select:not([disabled])') {
      return this.tagName === 'SELECT' && !this.disabled
    }
    if (part === 'textarea:not([disabled])') {
      return this.tagName === 'TEXTAREA' && !this.disabled
    }
    if (part === '[tabindex]:not([tabindex="-1"])') {
      return this.hasAttribute('tabindex') && this.tabIndex >= 0
    }
    if (/^[a-z]+$/i.test(part)) {
      return this.tagName === part.toUpperCase()
    }
    return false
  }

  querySelectorAll(sel: string): MockElement[] {
    const out: MockElement[] = []
    const walk = (el: MockElement) => {
      for (const c of el.children) {
        if (c.matchesSelector(sel)) out.push(c)
        walk(c)
      }
    }
    walk(this)
    return out
  }

  querySelector(sel: string): MockElement | null {
    return this.querySelectorAll(sel)[0] ?? null
  }
}

class MockDocument {
  body: MockElement
  documentElement: MockElement
  activeElement: MockElement | null = null
  listeners = new Map<string, Listener[]>()

  constructor() {
    this.documentElement = new MockElement('html', this)
    ;(this.documentElement as unknown as { _isRoot: boolean })._isRoot = true
    this.body = new MockElement('body', this)
    this.documentElement.append(this.body)
  }

  createElement(tag: string): MockElement {
    return new MockElement(tag, this)
  }

  createElementNS(_ns: string, tag: string): MockElement {
    return new MockElement(tag, this)
  }

  createTextNode(text: string): MockNode {
    const n = new MockNode()
    n.nodeType = 3
    n.textContentValue = text
    return n
  }

  copiedText = ''

  execCommand(cmd: string): boolean {
    if (cmd === 'copy') {
      const inputs = this.body.querySelectorAll('textarea')
      const last = inputs[inputs.length - 1]
      if (last) {
        this.copiedText = last.value
        return true
      }
    }
    return false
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
}

function withMockDom(fn: (ctx: { doc: MockDocument; win: Record<string, unknown>; dispatchWindowKey: (key: string, shiftKey?: boolean) => void }) => Promise<void> | void) {
  return async () => {
    const g = globalThis as Record<string, unknown>
    const prevDoc = g.document
    const prevWin = g.window
    const prevEl = g.HTMLElement
    const prevNode = g.Node
    const prevRaf = g.requestAnimationFrame

    const doc = new MockDocument()
    const winListeners = new Map<string, Listener[]>()
    const win = {
      innerWidth: 1280,
      innerHeight: 800,
      devicePixelRatio: 1,
      setTimeout: globalThis.setTimeout.bind(globalThis),
      clearTimeout: globalThis.clearTimeout.bind(globalThis),
      addEventListener(type: string, listener: Listener) {
        const arr = winListeners.get(type) ?? []
        arr.push(listener)
        winListeners.set(type, arr)
      },
      removeEventListener(type: string, listener: Listener) {
        const arr = winListeners.get(type)
        if (!arr) return
        const idx = arr.indexOf(listener)
        if (idx >= 0) arr.splice(idx, 1)
      },
      getComputedStyle(el: MockElement) {
        return {
          display: el.hidden ? 'none' : 'block',
          visibility: 'visible',
          zIndex: el.style.zIndex || 'auto'
        }
      }
    }

    g.document = doc
    g.window = win
    g.HTMLElement = MockElement
    g.Node = MockNode
    g.requestAnimationFrame = (cb: () => void) => {
      cb()
      return 1
    }

    const dispatchWindowKey = (key: string, shiftKey = false) => {
      const ev = {
        type: 'keydown',
        key,
        shiftKey,
        defaultPrevented: false,
        preventDefault() {
          this.defaultPrevented = true
        },
        stopPropagation() {}
      }
      for (const listener of [...(winListeners.get('keydown') ?? [])]) {
        listener(ev)
      }
    }

    try {
      await fn({ doc, win, dispatchWindowKey })
    } finally {
      g.document = prevDoc
      g.window = prevWin
      g.HTMLElement = prevEl
      g.Node = prevNode
      g.requestAnimationFrame = prevRaf
    }
  }
}

test(
  'mountDialogFocusTrap traps Tab/Shift+Tab, skips hidden/disabled, handles Escape, and restores focus',
  withMockDom(({ doc, dispatchWindowKey }) => {
    const trigger = doc.createElement('button')
    doc.body.append(trigger)
    trigger.focus()

    const dialog = doc.createElement('div')
    dialog.setAttribute('aria-modal', 'true')
    const b1 = doc.createElement('button')
    const bHidden = doc.createElement('button')
    bHidden.hidden = true
    const bDisabled = doc.createElement('button')
    bDisabled.disabled = true
    const b2 = doc.createElement('button')
    dialog.append(b1, bHidden, bDisabled, b2)
    doc.body.append(dialog)

    let closed = false
    const trap = mountDialogFocusTrap(dialog as unknown as HTMLElement, {
      onClose: () => {
        closed = true
      }
    })
    trap.focusInitial()
    assert.equal(doc.activeElement, b1)

    dispatchWindowKey('Tab', false)
    assert.equal(doc.activeElement, b2)

    dispatchWindowKey('Tab', false)
    assert.equal(doc.activeElement, b1)

    dispatchWindowKey('Tab', true)
    assert.equal(doc.activeElement, b2)

    dispatchWindowKey('Escape')
    assert.equal(closed, true)

    trap.destroy()
    assert.equal(doc.activeElement, trigger)
  })
)

test(
  'collabWizard validates Overleaf remote URL/ID, calls collab.addRemote, and recovers from RPC errors',
  withMockDom(async ({ doc }) => {
    const calls: Array<{ method: string; args: unknown }> = []
    let failNext = true

    const wizard = createCollabWizard({
      getLoc: () => ({ projectDir: '/paper' }),
      request: (async (method: string, args: unknown) => {
        calls.push({ method, args })
        if (failNext) throw new Error('Network unreachable')
        return {
          ok: true,
          remoteUrl: 'https://git.overleaf.com/0123456789abcdef01234567',
          status: {
            projectDir: '/paper',
            isRemoteWorkspace: false,
            isGitRepo: true,
            branch: 'main',
            head: 'abc',
            detected: 'overleaf',
            override: 'overleaf',
            effective: 'overleaf',
            provider: null,
            capabilities: ['overleaf-bridge', 'sync'],
            reason: 'Overleaf',
            readiness: 'ready',
            remotes: [],
            sync: null,
            overleaf: {
              projectId: '0123456789abcdef01234567',
              remoteName: 'overleaf',
              hasToken: false,
              protection: 'os-keyring'
            },
            github: null,
            review: { layout: 'v2', sharing: 'private', tracked: false, uncommitted: 0 },
            outbox: { pending: 0, needsPush: 0, failed: 0 },
            setup: [],
            checkedAt: 0
          }
        }
      }) as unknown as typeof orca.plugin.request
    })

    wizard.open({
      projectDir: '/paper',
      isRemoteWorkspace: false,
      isGitRepo: true,
      branch: 'main',
      head: 'abc',
      detected: 'overleaf',
      override: 'overleaf',
      effective: 'overleaf',
      provider: null,
      capabilities: ['overleaf-bridge'],
      reason: 'Missing Overleaf remote',
      readiness: 'needs-setup',
      remotes: [],
      sync: null,
      overleaf: { projectId: null, remoteName: null, hasToken: false, protection: 'os-keyring' },
      github: null,
      review: { layout: 'v2', sharing: 'private', tracked: false, uncommitted: 0 },
      outbox: { pending: 0, needsPush: 0, failed: 0 },
      setup: [],
      checkedAt: 0
    })

    const dialog = doc.body.querySelector('.lt-wizard-dialog')!
    const remoteInput = dialog.querySelector('input')!
    const connectBtn = dialog
      .querySelectorAll('button')
      .find((b) => b.textContent.includes('Connect Overleaf Remote'))!
    assert.ok(connectBtn)

    // Invalid ID shows inline validation error without RPC call
    remoteInput.value = 'not-valid'
    connectBtn.click()
    assert.equal(calls.length, 0)
    assert.equal(connectBtn.disabled, false)

    // Valid Overleaf URL calls collab.addRemote and re-enables button on failure
    remoteInput.value = 'https://www.overleaf.com/project/0123456789abcdef01234567'
    connectBtn.click()
    await new Promise((r) => setTimeout(r, 0))
    assert.equal(calls.length, 1)
    assert.equal(calls[0].method, 'collab.addRemote')
    assert.equal(connectBtn.disabled, false)
    assert.ok(dialog.querySelector('.lt-inline-status')!.textContent.includes('Network unreachable'))

    // Retry succeeds
    failNext = false
    connectBtn.click()
    await new Promise((r) => setTimeout(r, 0))
    assert.equal(calls.length, 2)
    wizard.destroy()
  })
)

test(
  'diagnosticsDrawer renders deterministic quick-fixes via inferIssueQuickFixes',
  withMockDom(({ doc }) => {
    let fixedKind = ''
    let fixedVal = ''
    const drawer = createDiagnosticsDrawer({
      onJumpToIssue: () => {},
      onAskAgentForIssue: () => {},
      onQuickFix: (_issue, fix) => {
        fixedKind = fix.kind
        fixedVal = fix.value
      }
    })
    doc.body.append(drawer.element as unknown as MockNode)
    drawer.setOpen(true)
    drawer.update({
      issues: [
        {
          severity: 'error',
          file: 'main.tex',
          line: 14,
          message: 'Undefined control sequence \\toprule'
        }
      ]
    })

    const fixBtns = (drawer.element as unknown as MockElement).querySelectorAll('.lt-issue-fix-btn')
    assert.equal(fixBtns.length, 1)
    assert.ok(fixBtns[0].textContent.includes('booktabs'))
    fixBtns[0].click()
    assert.equal(fixedKind, 'usepackage')
    assert.equal(fixedVal, 'booktabs')
    drawer.destroy()
  })
)

test(
  'toolbar keeps Review visible, portals overflow menu to .lt-app, and updates word stats',
  withMockDom(({ doc }) => {
    const app = doc.createElement('div')
    app.className = 'lt-app'
    doc.body.append(app)

    const toolbar = createToolbar({
      onModeChange: () => {},
      onFormat: () => {},
      onToggleFiles: () => {},
      onTogglePdf: () => {},
      onToggleDiagnostics: () => {},
      onToggleReview: () => {},
      onCompile: () => {}
    })
    app.append(toolbar.element as unknown as MockNode)

    const reviewBtn = (toolbar.element as unknown as MockElement).querySelector('.lt-review-btn')!
    assert.equal(reviewBtn.hidden, false)

    toolbar.setWordStats?.({ words: 1234, chars: 8901 })
    const pill = (toolbar.element as unknown as MockElement).querySelector('.lt-word-stats-pill')!
    assert.equal(pill.hidden, false)
    assert.ok(pill.textContent.includes('1,234'))

    // Status pill hides during compiling so "Compiling..." is not duplicated beside the Compile button
    const statusPill = (toolbar.element as unknown as MockElement).querySelector('.lt-status-pill')!
    toolbar.setCustomStatus('compiling', 'Compiling...')
    assert.equal(statusPill.hidden, true)
    toolbar.setCustomStatus('ok', '1.1 s · 2 pp')
    assert.equal(statusPill.hidden, false)

    // Code mode hides visual formatting buttons while keeping the Editor Sub-Bar (Files/Issues/Review/Cite/Ask Agent) visible
    toolbar.setMode('code')
    const fmtGroup = (toolbar.editorBar as unknown as MockElement).querySelector('.lt-format-group')!
    assert.equal(toolbar.editorBar.hidden, false)
    assert.equal(fmtGroup.hidden, true)
    toolbar.setMode('visual')
    assert.equal(fmtGroup.hidden, false)

    const moreBtn = (toolbar.element as unknown as MockElement).querySelector('.lt-more-btn')!
    moreBtn.click()
    const ovMenu = app.querySelector('.lt-overflow-menu')!
    assert.ok(ovMenu)
    assert.equal(ovMenu.parentElement, app)
    assert.equal(ovMenu.hidden, false)
    assert.equal((toolbar.element as unknown as MockElement).classList.contains('has-open-menu'), true)

    toolbar.destroy()
  })
)

test(
  'fileSidebar switches between Files and Outline tabs and renders active outline section',
  withMockDom(({ doc }) => {
    let jumpedTitle = ''
    const sidebar = createFileSidebar({
      onSelectFile: () => {},
      onSaveActiveFile: () => {}
    })
    doc.body.append(sidebar.element as unknown as MockNode)
    sidebar.setOpen(true)
    sidebar.setOutline?.(
      [
        { level: 1, kind: 'section', title: 'Introduction', file: 'main.tex', line: 10, words: 120 },
        { level: 1, kind: 'section', title: 'Methods', file: 'main.tex', line: 30, words: 240 }
      ],
      35,
      (entry) => {
        jumpedTitle = entry.title
      }
    )
    sidebar.setActiveTab?.('outline')
    assert.equal(sidebar.getActiveTab?.(), 'outline')

    const items = (sidebar.element as unknown as MockElement).querySelectorAll('.lt-sidebar-outline-list .lt-heatmap-item')
    assert.equal(items.length, 2)
    assert.equal(items[1].classList.contains('is-current'), true)
    items[0].click()
    assert.equal(jumpedTitle, 'Introduction')
    sidebar.destroy()
  })
)

test(
  'bundleModal and templateModal expose aria-modal, focus trap, and action callbacks',
  withMockDom(async ({ doc, dispatchWindowKey }) => {
    let exportedOpts: unknown = null
    const bundle = createBundleModal({
      onExport: async (opts) => {
        exportedOpts = opts
        return { ok: true, filename: 'paper-arxiv.zip', fileCount: 4 }
      }
    })
    bundle.open()
    const bDialog = doc.body.querySelector('.lt-bundle-dialog')!
    assert.equal(bDialog.getAttribute('aria-modal'), 'true')
    const expBtn = bDialog.querySelectorAll('button').find((b) => b.textContent.includes('Export .zip'))!
    expBtn.click()
    await new Promise((r) => setTimeout(r, 0))
    assert.deepEqual(exportedOpts, { stripComments: true, excludeUnused: true, includeBbl: true })
    assert.equal(bundle.isOpen(), false)
    bundle.destroy()

    let createdPath = ''
    const tpl = createTemplateModal({
      onCreateFile: async (_item, filePath) => {
        createdPath = filePath
      }
    })
    tpl.open()
    const tDialog = doc.body.querySelector('.lt-template-dialog')!
    assert.equal(tDialog.getAttribute('aria-modal'), 'true')
    const createBtn = tDialog.querySelectorAll('button').find((b) => b.textContent.includes('Create file'))!
    createBtn.click()
    await new Promise((r) => setTimeout(r, 0))
    assert.equal(createdPath, 'article.tex')
    assert.equal(tpl.isOpen(), false)

    tpl.open()
    dispatchWindowKey('Escape')
    assert.equal(tpl.isOpen(), false)
    tpl.destroy()
  })
)

test(
  'mountDialogFocusTrap gives Escape precedence to topmost sibling modal by z-index and DOM order',
  withMockDom(({ doc, dispatchWindowKey }) => {
    const presenter = doc.createElement('div')
    presenter.setAttribute('aria-modal', 'true')
    presenter.style.zIndex = '90'
    const pBtn = doc.createElement('button')
    presenter.append(pBtn)

    const paletteBackdrop = doc.createElement('div')
    paletteBackdrop.style.zIndex = '100'
    const palette = doc.createElement('div')
    palette.setAttribute('aria-modal', 'true')
    const palInput = doc.createElement('input')
    palette.append(palInput)
    paletteBackdrop.append(palette)

    // Append higher-z-index palette BEFORE presenter in DOM to verify z-index beats DOM order
    doc.body.append(paletteBackdrop, presenter)

    let presenterClosed = false
    let paletteClosed = false
    const presenterTrap = mountDialogFocusTrap(presenter as unknown as HTMLElement, {
      onClose: () => {
        presenterClosed = true
      }
    })
    const paletteTrap = mountDialogFocusTrap(palette as unknown as HTMLElement, {
      onClose: () => {
        paletteClosed = true
      }
    })

    dispatchWindowKey('Escape')
    assert.equal(paletteClosed, true)
    assert.equal(presenterClosed, false)

    // When higher-z-index modal hides, lower-z-index modal handles Escape
    paletteBackdrop.hidden = true
    dispatchWindowKey('Escape')
    assert.equal(presenterClosed, true)

    // Equal z-index tie-breaks to latest DOM order
    paletteBackdrop.hidden = false
    presenter.style.zIndex = '100'
    doc.body.append(presenter) // move presenter after paletteBackdrop in DOM
    presenterClosed = false
    paletteClosed = false
    dispatchWindowKey('Escape')
    assert.equal(presenterClosed, true)
    assert.equal(paletteClosed, false)

    paletteTrap.destroy()
    presenterTrap.destroy()
  })
)

test(
  'templateModal preserves radio card DOM nodes and focus on click and navigates with arrow keys',
  withMockDom(({ doc }) => {
    const tpl = createTemplateModal({
      onCreateFile: async () => {}
    })
    tpl.open()

    const dialog = doc.body.querySelector('.lt-template-dialog')!
    const grid = dialog.querySelector('.lt-template-grid')!
    const cardsBefore = grid.querySelectorAll('.lt-template-card')
    assert.equal(cardsBefore.length, 6)
    assert.equal(cardsBefore[0].getAttribute('aria-checked'), 'true')
    assert.equal(cardsBefore[0].tabIndex, 0)
    assert.equal(cardsBefore[1].getAttribute('aria-checked'), 'false')
    assert.equal(cardsBefore[1].tabIndex, -1)

    // Click second radio card: DOM nodes preserved, selection + roving tabindex updated in-place
    cardsBefore[1].focus()
    cardsBefore[1].click()
    const cardsAfter = grid.querySelectorAll('.lt-template-card')
    assert.equal(cardsAfter[1], cardsBefore[1])
    assert.equal(doc.activeElement, cardsBefore[1])
    assert.equal(cardsAfter[1].classList.contains('is-selected'), true)
    assert.equal(cardsAfter[1].getAttribute('aria-checked'), 'true')
    assert.equal(cardsAfter[1].tabIndex, 0)
    assert.equal(cardsAfter[0].tabIndex, -1)

    // ArrowDown moves selection & focus to next radio card
    grid.dispatchEvent({ type: 'keydown', key: 'ArrowDown' })
    assert.equal(doc.activeElement, cardsBefore[2])
    assert.equal(cardsBefore[2].getAttribute('aria-checked'), 'true')
    assert.equal(cardsBefore[2].tabIndex, 0)

    // End moves to last, Home moves back to first
    grid.dispatchEvent({ type: 'keydown', key: 'End' })
    assert.equal(doc.activeElement, cardsBefore[5])
    grid.dispatchEvent({ type: 'keydown', key: 'Home' })
    assert.equal(doc.activeElement, cardsBefore[0])

    tpl.refreshLocale()
    assert.ok(cardsBefore[0].textContent.includes('LaTeX Article'))
    tpl.destroy()
  })
)

test(
  'citeModal filters local .bib entries, resolves DOI/arXiv without Zotero, and handles Escape',
  withMockDom(async ({ doc, dispatchWindowKey }) => {
    const inserted: string[] = []
    const resolvedQueries: string[] = []
    let zoteroPicked = false

    const cite = createCiteModal({
      getEntries: () => [
        { key: 'vaswani2017attention', title: 'Attention Is All You Need', author: 'Vaswani et al.', year: '2017' },
        { key: 'devlin2019bert', title: 'BERT Pre-training', author: 'Devlin et al.', year: '2019' }
      ],
      onInsertCitation: (key) => {
        inserted.push(key)
      },
      onResolveIdentifier: async (query) => {
        resolvedQueries.push(query)
        return {
          ok: true,
          key: 'dosovitskiy2021vit',
          entry: { key: 'dosovitskiy2021vit', title: 'An Image is Worth 16x16 Words', author: 'Dosovitskiy', year: '2021' }
        }
      },
      onPickZotero: () => {
        zoteroPicked = true
        return ['zotero2024key']
      },
      zoteroAvailable: false
    })

    cite.open()
    const dialog = doc.body.querySelector('.lt-cite-modal')!
    assert.equal(dialog.getAttribute('aria-modal'), 'true')

    const zoteroBtn = dialog.querySelector('.lt-cite-zotero-btn')!
    const offlineNote = dialog.querySelector('.lt-cite-offline-note')!
    assert.equal(zoteroBtn.hidden, true)
    assert.equal(offlineNote.hidden, false)

    // Filter local .bib entries and click Insert
    const searchInput = dialog.querySelector('.lt-cite-search-input')!
    searchInput.value = 'bert'
    searchInput.dispatchEvent({ type: 'input' })
    const items = dialog.querySelectorAll('.lt-cite-item')
    assert.equal(items.length, 1)
    const insertBtn = items[0].querySelector('.lt-cite-insert-btn')!
    insertBtn.click()
    await new Promise((r) => setTimeout(r, 0))
    assert.deepEqual(inserted, ['devlin2019bert'])
    assert.equal(cite.isOpen(), false)

    // Resolve arXiv URL without Zotero
    cite.open()
    searchInput.value = 'https://arxiv.org/abs/2010.11929'
    searchInput.dispatchEvent({ type: 'input' })
    assert.equal(dialog.querySelectorAll('.lt-cite-item').length, 0)
    const lookupBtn = dialog.querySelector('.lt-cite-lookup-btn')!
    lookupBtn.click()
    await new Promise((r) => setTimeout(r, 0))
    assert.deepEqual(resolvedQueries, ['https://arxiv.org/abs/2010.11929'])
    assert.deepEqual(inserted, ['devlin2019bert', 'dosovitskiy2021vit'])
    assert.equal(cite.isOpen(), false)

    // Zotero available mode + Escape close
    cite.setZoteroAvailable(true)
    cite.open()
    assert.equal(zoteroBtn.hidden, false)
    zoteroBtn.click()
    await new Promise((r) => setTimeout(r, 0))
    assert.equal(zoteroPicked, true)
    assert.equal(cite.isOpen(), false)

    cite.open()
    dispatchWindowKey('Escape')
    assert.equal(cite.isOpen(), false)
    cite.destroy()
  })
)

test(
  'sshSetupModal enables remoteCompile, copies check command, re-checks tools, and closes on Escape',
  withMockDom(async ({ doc, dispatchWindowKey }) => {
    let enabledCalls = 0
    let recheckCalls = 0

    const sshModal = createSshSetupModal({
      onEnableRemoteCompile: async () => {
        enabledCalls += 1
        return true
      },
      onRecheckTools: async () => {
        recheckCalls += 1
        return { toolsFound: true, engines: ['pdflatex', 'xelatex'], distribution: 'TeX Live 2025' }
      }
    })

    sshModal.open({
      remoteCompileEnabled: false,
      isRemoteWorkspace: true,
      hostLabel: 'gpu-box',
      remoteHostMap: { 'gpu-box': 'lab-ssh' }
    })

    const dialog = doc.body.querySelector('.lt-ssh-modal')!
    assert.equal(dialog.getAttribute('aria-modal'), 'true')
    assert.ok(dialog.textContent.includes('gpu-box'))
    assert.ok(dialog.textContent.includes('gpu-box → lab-ssh'))

    const enableBtn = dialog.querySelector('.lt-ssh-enable-btn')!
    enableBtn.click()
    await new Promise((r) => setTimeout(r, 0))
    assert.equal(enabledCalls, 1)

    const copyBtn = dialog.querySelector('.lt-ssh-copy-btn')!
    copyBtn.click()
    await new Promise((r) => setTimeout(r, 0))
    assert.equal(doc.copiedText, SSH_TOOL_CHECK_COMMAND)

    const recheckBtn = dialog.querySelector('.lt-ssh-recheck-btn')!
    recheckBtn.click()
    await new Promise((r) => setTimeout(r, 0))
    assert.equal(recheckCalls, 1)
    assert.ok(dialog.textContent.includes('pdflatex'))

    dispatchWindowKey('Escape')
    assert.equal(sshModal.isOpen(), false)
    sshModal.destroy()
  })
)

test(
  'citeModal resolves DOI/arXiv pasted directly into the search input',
  withMockDom(async ({ doc }) => {
    const inserted: string[] = []
    const resolved: string[] = []
    const cite = createCiteModal({
      onInsertCitation: (k) => {
        inserted.push(k)
      },
      onResolveIdentifier: async (q) => {
        resolved.push(q)
        return 'vaswani2017attention'
      }
    })
    cite.open()
    const searchInput = doc.body.querySelector('.lt-cite-search-input')!
    searchInput.dispatchEvent({
      type: 'paste',
      clipboardData: { getData: () => '10.5555/3295222.3295349' }
    })
    await new Promise((r) => setTimeout(r, 0))
    assert.deepEqual(resolved, ['10.5555/3295222.3295349'])
    assert.deepEqual(inserted, ['vaswani2017attention'])
    assert.equal(cite.isOpen(), false)
    cite.destroy()
  })
)

test(
  'refreshLocale updates labels across review components and modals cleanly',
  withMockDom(async ({ doc }) => {
    const toolbar = createToolbar({
      onModeChange: () => {},
      onFormat: () => {},
      onToggleFiles: () => {},
      onTogglePdf: () => {},
      onToggleDiagnostics: () => {},
      onToggleReview: () => {},
      onCompile: () => {}
    })
    const sidebar = createFileSidebar({ onSelectFile: () => {}, onSaveActiveFile: () => {} })
    const rail = createReviewRail({
      onAddComment: () => {},
      onAddSuggestion: () => {},
      onReplyThread: () => {},
      onToggleResolveThread: () => {},
      onDeleteThread: () => {},
      onAcceptSuggestion: () => {},
      onRejectSuggestion: () => {},
      onDeleteSuggestion: () => {},
      onFocusItem: () => {},
      onExportReviewNotes: () => {},
      onImportLatexMarkup: () => {}
    })
    const drawer = createReviewDrawer({
      onRefreshGitLog: () => {},
      onLoadGitDiff: () => {},
      onGenerateVisualDiffPdf: () => {},
      onRefreshOverleafStatus: () => {}
    })
    const badge = createCollabBadge({
      onSetOverride: () => {},
      onSetSharing: () => {},
      onFetch: () => {},
      onPull: () => {},
      onRequestPush: () => {},
      onCommitReview: () => {},
      onMigrateReview: () => {},
      onOpenWizard: () => {}
    })
    const bundle = createBundleModal({ onExport: async () => ({ ok: true }) })
    const shortcuts = createShortcutsModal()
    const wizard = createCollabWizard({ getLoc: () => ({ projectDir: '/p' }) })
    const merge = createMergeModal({
      onLoadPreview: async () => ({
        remote: 'origin',
        remoteBranch: 'main',
        localBranch: 'main',
        isOverleaf: false,
        ahead: 0,
        behind: 0,
        inMerge: false,
        localFiles: [],
        remoteFiles: [],
        overlappingFiles: [],
        dirtyOverlapFiles: [],
        dirtyOtherFiles: [],
        conflictFiles: []
      }),
      onRunMerge: async () => ({ ok: true, status: {} as never }),
      onResolveMerge: async () => ({ ok: true, status: {} as never })
    })
    const ignore = createIgnoreModal({
      onLoadState: async () => ({
        isGitRepo: false,
        hasOverleaf: false,
        scopes: {
          gitignore: { scope: 'gitignore', exists: false, enabledPresetIds: [], customPatterns: [], stillTrackedFiles: [], excludedTrackedFiles: [] },
          local: { scope: 'local', exists: false, enabledPresetIds: [], customPatterns: [], stillTrackedFiles: [], excludedTrackedFiles: [] },
          overleaf: { scope: 'overleaf', exists: false, enabledPresetIds: [], customPatterns: [], stillTrackedFiles: [], excludedTrackedFiles: [] }
        },
        entries: []
      }),
      onSaveScope: async () => ({ ok: true, state: {} as never, status: {} as never }),
      onUntrackPaths: async () => ({ ok: true, state: {} as never, status: {} as never })
    })
    const askAgent = createAskAgentModal({ onSubmit: () => {} })
    const palette = createPalette({
      getView: () => null,
      getProjectData: () => null,
      getActions: () => [],
      onJumpToFileLine: () => {},
      onOpenFile: () => {}
    })
    const presenter = createBeamerPresenter()
    const cite = createCiteModal({ onInsertCitation: () => {} })
    const ssh = createSshSetupModal({ onEnableRemoteCompile: () => true, onRecheckTools: () => ({}) })

    doc.body.append(
      toolbar.element as unknown as MockNode,
      sidebar.element as unknown as MockNode,
      rail.element as unknown as MockNode,
      drawer.element as unknown as MockNode,
      badge.element as unknown as MockNode
    )

    try {
      setUiLocale('fr')
      toolbar.refreshLocale?.()
      sidebar.refreshLocale?.()
      rail.refreshLocale?.()
      drawer.refreshLocale?.()
      badge.refreshLocale?.()
      bundle.refreshLocale?.()
      shortcuts.refreshLocale?.()
      wizard.refreshLocale?.()
      merge.refreshLocale?.()
      ignore.refreshLocale?.()
      askAgent.refreshLocale?.()
      palette.refreshLocale?.()
      presenter.refreshLocale?.()
      cite.refreshLocale()
      ssh.refreshLocale()

      assert.notEqual(
        (toolbar.element as unknown as MockElement).querySelector('.lt-compile-btn')?.textContent,
        ''
      )
    } finally {
      setUiLocale(null)
      toolbar.destroy()
      sidebar.destroy()
      rail.destroy()
      drawer.destroy()
      badge.destroy()
      bundle.destroy()
      shortcuts.destroy()
      wizard.destroy()
      merge.destroy()
      ignore.destroy()
      askAgent.destroy()
      palette.destroy()
      presenter.destroy()
      cite.destroy()
      ssh.destroy()
    }
  })
)

test(
  'citeModal supports free-text Crossref search and Add & Cite',
  withMockDom(async ({ doc }) => {
    const onlineQueries: string[] = []
    const resolvedDois: string[] = []
    const inserted: string[] = []

    const cite = createCiteModal({
      getEntries: () => [],
      onInsertCitation: (key) => {
        inserted.push(key)
      },
      onResolveIdentifier: async (id) => {
        resolvedDois.push(id)
        return {
          ok: true,
          key: 'he2016deep',
          entry: { key: 'he2016deep', title: 'Deep Residual Learning', author: 'He et al.', year: '2016' }
        }
      },
      onSearchOnline: async (query) => {
        onlineQueries.push(query)
        return [
          {
            doi: '10.1109/CVPR.2016.90',
            title: 'Deep Residual Learning for Image Recognition',
            authors: 'Kaiming He, Xiangyu Zhang',
            year: '2016',
            venue: 'CVPR'
          }
        ]
      }
    })

    cite.open()
    const dialog = doc.body.querySelector('.lt-cite-modal')!
    const searchInput = dialog.querySelector('.lt-cite-search-input')!
    const crossrefBtn = dialog.querySelector('.lt-cite-crossref-btn')!
    assert.equal(crossrefBtn.hidden, false)
    assert.equal(crossrefBtn.disabled, true)

    searchInput.value = 'residual learning'
    searchInput.dispatchEvent({ type: 'input' })
    assert.equal(crossrefBtn.disabled, false)

    // Pressing Enter when local results are empty triggers online Crossref search
    searchInput.dispatchEvent({ type: 'keydown', key: 'Enter' })
    await new Promise((r) => setTimeout(r, 0))
    assert.deepEqual(onlineQueries, ['residual learning'])

    const onlineRows = dialog.querySelectorAll('.lt-cite-online-item')
    assert.equal(onlineRows.length, 1)
    assert.ok(onlineRows[0].textContent.includes('Deep Residual Learning'))

    const addBtn = onlineRows[0].querySelector('.lt-cite-add-btn')!
    addBtn.click()
    await new Promise((r) => setTimeout(r, 0))
    assert.deepEqual(resolvedDois, ['10.1109/CVPR.2016.90'])
    assert.deepEqual(inserted, ['he2016deep'])
    assert.equal(cite.isOpen(), false)
    cite.destroy()
  })
)

test(
  'citeModal prefers onInsertBibtex over onResolveIdentifier when Crossref result has both bibtex and doi',
  withMockDom(async ({ doc }) => {
    const bibtexInserts: Array<{ bibtex: string; key?: string }> = []
    const resolvedDois: string[] = []
    const inserted: string[] = []

    const cite = createCiteModal({
      getEntries: () => [],
      onInsertCitation: (key) => {
        inserted.push(key)
      },
      onInsertBibtex: async (bibtex, meta) => {
        bibtexInserts.push({ bibtex, key: meta?.key })
        return { ok: true, key: meta?.key ?? 'vaswani2017attention' }
      },
      onResolveIdentifier: async (doi) => {
        resolvedDois.push(doi)
        return { ok: true, key: 'fallback2020key' }
      },
      onSearchOnline: async () => [
        {
          doi: '10.5555/3295222.3295349',
          key: 'vaswani2017attention',
          title: 'Attention Is All You Need',
          authors: 'Ashish Vaswani et al.',
          year: '2017',
          bibtex: '@inproceedings{vaswani2017attention, title={Attention Is All You Need}}'
        },
        {
          doi: '10.1109/CVPR.2016.90',
          title: 'Deep Residual Learning',
          authors: 'Kaiming He et al.',
          year: '2016'
        }
      ]
    })

    cite.open()
    const dialog = doc.body.querySelector('.lt-cite-modal')!
    const searchInput = dialog.querySelector('.lt-cite-search-input')!
    searchInput.value = 'attention'
    searchInput.dispatchEvent({ type: 'input' })
    searchInput.dispatchEvent({ type: 'keydown', key: 'Enter' })
    await new Promise((r) => setTimeout(r, 0))

    const onlineRows = dialog.querySelectorAll('.lt-cite-online-item')
    assert.equal(onlineRows.length, 2)

    // First item has BOTH doi and bibtex -> uses onInsertBibtex without calling onResolveIdentifier
    onlineRows[0].querySelector('.lt-cite-add-btn')!.click()
    await new Promise((r) => setTimeout(r, 0))
    assert.equal(bibtexInserts.length, 1)
    assert.equal(bibtexInserts[0].key, 'vaswani2017attention')
    assert.deepEqual(resolvedDois, [])
    assert.deepEqual(inserted, ['vaswani2017attention'])
    assert.equal(cite.isOpen(), false)

    // Second item lacks bibtex -> falls back to onResolveIdentifier(doi)
    cite.open()
    searchInput.value = 'residual'
    searchInput.dispatchEvent({ type: 'input' })
    searchInput.dispatchEvent({ type: 'keydown', key: 'Enter' })
    await new Promise((r) => setTimeout(r, 0))

    const rows2 = dialog.querySelectorAll('.lt-cite-online-item')
    rows2[1].querySelector('.lt-cite-add-btn')!.click()
    await new Promise((r) => setTimeout(r, 0))
    assert.deepEqual(resolvedDois, ['10.1109/CVPR.2016.90'])
    assert.deepEqual(inserted, ['vaswani2017attention', 'fallback2020key'])
    assert.equal(cite.isOpen(), false)

    cite.destroy()
  })
)

test(
  'templateModal multi-file-paper scaffold invokes onCreateProjectScaffold and hides buffer insert',
  withMockDom(async ({ doc }) => {
    const scaffoldDirs: string[] = []
    let createFileCalled = false

    const tpl = createTemplateModal({
      onCreateFile: async () => {
        createFileCalled = true
      },
      onCreateProjectScaffold: async (baseDir) => {
        scaffoldDirs.push(baseDir)
      },
      onInsertIntoBuffer: async () => {}
    })

    tpl.open({ canInsertIntoBuffer: true })
    const dialog = doc.body.querySelector('.lt-template-dialog')!
    const multiCard = dialog
      .querySelectorAll('.lt-template-card')
      .find((c) => c.dataset.templateId === 'multi-file-paper')!
    assert.ok(multiCard)

    const insertBtn = dialog.querySelectorAll('button').find((b) => b.textContent.includes('Insert into current buffer'))!
    assert.equal(insertBtn.hidden, false)

    multiCard.click()
    assert.equal(insertBtn.hidden, true)

    const pathInput = dialog.querySelector('input')!
    assert.equal(pathInput.value, 'main.tex')
    pathInput.value = 'manuscript/main.tex'
    pathInput.dispatchEvent({ type: 'input' })

    const createBtn = dialog.querySelectorAll('button').find((b) => b.textContent.includes('Create file'))!
    createBtn.click()
    await new Promise((r) => setTimeout(r, 0))

    assert.equal(createFileCalled, false)
    assert.deepEqual(scaffoldDirs, ['manuscript'])
    assert.equal(tpl.isOpen(), false)
    tpl.destroy()
  })
)

test(
  'collabWizard offers 1-click Git init with Overleaf connect and in-wizard Overleaf token saving',
  withMockDom(async ({ doc }) => {
    const rpcCalls: Array<{ method: string; args: Record<string, unknown> }> = []
    const savedSecrets: Array<{ key: string; value: string }> = []

    const wizard = createCollabWizard({
      getLoc: () => ({ projectDir: '/paper' }),
      secrets: {
        set: async (key, value) => {
          savedSecrets.push({ key, value })
        },
        delete: async () => {}
      },
      request: (async (method: string, args: Record<string, unknown>) => {
        rpcCalls.push({ method, args })
        return {
          ok: true,
          remoteUrl: 'https://git.overleaf.com/0123456789abcdef01234567',
          status: {
            projectDir: '/paper',
            isRemoteWorkspace: false,
            isGitRepo: true,
            branch: 'main',
            head: 'abc',
            detected: 'overleaf',
            override: 'overleaf',
            effective: 'overleaf',
            provider: null,
            capabilities: ['overleaf-bridge', 'sync'],
            reason: 'Overleaf',
            readiness: 'ready',
            remotes: [],
            sync: null,
            overleaf: {
              projectId: '0123456789abcdef01234567',
              remoteName: 'overleaf',
              hasToken: true,
              protection: 'os-keyring'
            },
            github: null,
            review: { layout: 'v2', sharing: 'private', tracked: false, uncommitted: 0 },
            outbox: { pending: 0, needsPush: 0, failed: 0 },
            setup: [],
            checkedAt: 0
          }
        }
      }) as unknown as typeof orca.plugin.request
    })

    wizard.open({
      projectDir: '/paper',
      isRemoteWorkspace: false,
      isGitRepo: false,
      branch: null,
      head: null,
      detected: 'personal',
      override: 'auto',
      effective: 'personal',
      provider: null,
      capabilities: [],
      reason: 'Not a Git repository',
      readiness: 'needs-setup',
      remotes: [],
      sync: null,
      overleaf: { projectId: null, remoteName: null, hasToken: false, protection: 'os-keyring' },
      github: null,
      review: { layout: 'v2', sharing: 'private', tracked: false, uncommitted: 0 },
      outbox: { pending: 0, needsPush: 0, failed: 0 },
      setup: [],
      checkedAt: 0
    })

    const dialog = doc.body.querySelector('.lt-wizard-dialog')!
    const tokenInput = dialog.querySelector('.lt-wizard-inline-token-input')!
    const saveTokBtn = dialog.querySelector('.lt-wizard-inline-token-btn')!
    tokenInput.value = 'olp_secret_token_123'
    saveTokBtn.click()
    await new Promise((r) => setTimeout(r, 0))
    assert.deepEqual(savedSecrets, [{ key: 'overleaf_git_token', value: 'olp_secret_token_123' }])

    const connectBtn = dialog.querySelector('.lt-wizard-connect-btn')!
    assert.ok(connectBtn.textContent.includes('Initialize Git & Connect Overleaf'))
    const urlInput = dialog.querySelector('input')!
    urlInput.value = '0123456789abcdef01234567'
    connectBtn.click()
    await new Promise((r) => setTimeout(r, 0))

    assert.equal(rpcCalls.length, 1)
    assert.equal(rpcCalls[0].method, 'collab.addRemote')
    assert.equal(rpcCalls[0].args.initGit, true)
    assert.equal(rpcCalls[0].args.urlOrId, '0123456789abcdef01234567')
    wizard.destroy()
  })
)

test(
  'PDF pane shows actionable Remote SSH opt-in card when remoteCompile is disabled and wires CTA callbacks',
  withMockDom(async ({ doc }) => {
    setUiLocale('en')
    const prevResizeObserver = (globalThis as { ResizeObserver?: unknown }).ResizeObserver
    const prevIntersectionObserver = (globalThis as { IntersectionObserver?: unknown }).IntersectionObserver
    class MockObserver {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
    ;(globalThis as { ResizeObserver?: unknown }).ResizeObserver = MockObserver
    ;(globalThis as { IntersectionObserver?: unknown }).IntersectionObserver = MockObserver
    try {
      let enableClicks = 0
      let configClicks = 0
      const pane = createPdfPane({
        onEnableRemoteCompile: () => {
          enableClicks += 1
        },
        onConfigureSshCompile: () => {
          configClicks += 1
        }
      })
      doc.body.append(pane.element as unknown as MockElement)

      const remoteCard = pane.element.querySelector('.lt-remote-optin-card') as unknown as MockElement
      const welcomeCard = pane.element.querySelector('.lt-welcome-card') as unknown as MockElement
      assert.ok(remoteCard)
      assert.ok(welcomeCard)
      assert.equal(remoteCard.hidden, true, 'remote opt-in card starts hidden')

      pane.setRemoteCompileDisabled?.(true)
      assert.equal(remoteCard.hidden, false, 'remote opt-in card appears when remoteCompile is off')
      assert.equal(welcomeCard.hidden, true, 'welcome card hides while remote opt-in card is active')

      const enableBtn = remoteCard.querySelector('.lt-remote-enable-btn') as unknown as MockElement
      const configBtn = remoteCard.querySelector('.lt-remote-config-btn') as unknown as MockElement
      assert.ok(enableBtn.textContent.includes('Enable Remote SSH Compile'))
      assert.ok(configBtn.textContent.includes('Configure SSH compile'))

      enableBtn.click()
      await new Promise((r) => setTimeout(r, 0))
      configBtn.click()
      assert.equal(enableClicks, 1)
      assert.equal(configClicks, 1)

      pane.setRemoteCompileDisabled?.(false)
      assert.equal(remoteCard.hidden, true, 'remote opt-in card hides once enabled')
      pane.destroy()
    } finally {
      ;(globalThis as { ResizeObserver?: unknown }).ResizeObserver = prevResizeObserver
      ;(globalThis as { IntersectionObserver?: unknown }).IntersectionObserver = prevIntersectionObserver
    }
  })
)

test(
  'reviewDrawer Push Preflight dialog pins footer actions separately from scrollable body and submits on Cmd/Ctrl+Enter',
  withMockDom(async ({ doc }) => {
    setUiLocale('en')
    const submitted: Array<{ paths: string[]; message: string; pushAfter: boolean }> = []
    const drawer = createReviewDrawer({
      onRefreshGitLog: async () => {},
      onLoadGitDiff: async () => {},
      onGenerateVisualDiffPdf: async () => {},
      onRefreshOverleafStatus: async () => {},
      onCommitAndPush: async (params) => {
        submitted.push({ paths: params.paths, message: params.message, pushAfter: params.pushAfter })
        return { ok: true }
      }
    })
    doc.body.append(drawer.element as unknown as MockElement)

    drawer.openPushPreflightDialog({
      preflightId: 'pf-1',
      expiresAt: Date.now() + 60_000,
      target: { remote: 'origin', branch: 'main', kind: 'github' },
      commits: 0,
      behind: 0,
      risk: 'none',
      reasons: [],
      files: [],
      uncommitted: Array.from({ length: 12 }, (_, idx) => ({
        rel: idx === 11 ? 'main.tex' : `figures/figure${idx + 1}.pdf`,
        status: 'modified' as const,
        staged: false,
        unstaged: true
      })),
      affectedExternalThreads: []
    })

    const dialog = drawer.element.querySelector('.lt-push-preflight-dialog') as unknown as MockElement
    const head = dialog.querySelector('.lt-drawer-dialog-head') as unknown as MockElement
    const body = dialog.querySelector('.lt-drawer-dialog-body') as unknown as MockElement
    const footer = dialog.querySelector('.lt-drawer-dialog-footer') as unknown as MockElement
    assert.ok(dialog)
    assert.ok(head, 'dialog must have a pinned header')
    assert.ok(body, 'dialog must have a dedicated scrollable body')
    assert.ok(footer, 'dialog must have a dedicated pinned footer')

    const msgInput = body.querySelector('.lt-input') as unknown as MockElement
    assert.ok(msgInput, 'commit message input lives in dialog body')

    const footerBtns = Array.from(footer.querySelectorAll('button')) as unknown as MockElement[]
    const commitAndPushBtn = footerBtns.find((b) => b.textContent.includes('Commit & Push'))
    assert.ok(commitAndPushBtn, 'Commit & Push button must live in pinned footer')

    // Cmd/Ctrl+Enter inside commit message input triggers Commit & Push
    msgInput.dispatchEvent({ type: 'keydown', key: 'Enter', metaKey: true, ctrlKey: false })
    await new Promise((r) => setTimeout(r, 0))
    assert.equal(submitted.length, 1)
    assert.equal(submitted[0].pushAfter, true)
    assert.equal(submitted[0].paths.length, 12)

    drawer.destroy()
  })
)

test('formatBadgeSummary displays ahead/behind arrows on GitHub pill alongside link PR or PR number', () => {
  setUiLocale('en')
  const base = {
    projectDir: '/paper',
    isRemoteWorkspace: false,
    isGitRepo: true,
    branch: 'main',
    head: 'abc1234',
    detected: 'shared' as const,
    effective: 'shared' as const,
    override: 'auto' as const,
    provider: 'github' as const,
    readiness: 'ready' as const,
    reason: 'GitHub remote detected',
    inMerge: false,
    capabilities: ['sync' as const, 'pr-sync' as const],
    remotes: [],
    overleaf: null,
    review: { layout: 'v2' as const, sharing: 'private' as const, tracked: false, uncommitted: 0 },
    outbox: { pending: 0, needsPush: 0, failed: 0 },
    setup: [],
    checkedAt: Date.now()
  }

  const withLinkPr = formatBadgeSummary({
    ...base,
    github: { runner: 'local', ghFound: true, authed: true, login: 'user', pr: null, lastSyncAt: null, stale: false, rateLimit: null },
    sync: { remote: 'origin', localBranch: 'main', remoteBranch: 'main', ahead: 2, behind: 1, fetchedAt: Date.now(), stale: false }
  })
  assert.match(withLinkPr.text, /GitHub · link PR · 2↑ 1↓/)

  const syncedZero = formatBadgeSummary({
    ...base,
    github: { runner: 'local', ghFound: true, authed: true, login: 'user', pr: null, lastSyncAt: null, stale: false, rateLimit: null },
    sync: { remote: 'origin', localBranch: 'main', remoteBranch: 'main', ahead: 0, behind: 0, fetchedAt: Date.now(), stale: false }
  })
  assert.equal(syncedZero.text.includes('↑'), false)
})

test(
  'fileTabs manages multi-file tabs, basename disambiguation, dirty close prompt, and quick-open picker',
  withMockDom(async ({ doc }) => {
    setUiLocale('en')
    const labels = computeTabDisplayLabels(['main.tex', 'ch1/intro.tex', 'ch2/intro.tex', 'references.bib'])
    assert.equal(labels.get('main.tex'), 'main.tex')
    assert.equal(labels.get('references.bib'), 'references.bib')
    assert.equal(labels.get('ch1/intro.tex'), 'ch1/intro.tex')
    assert.equal(labels.get('ch2/intro.tex'), 'ch2/intro.tex')

    const selected: string[] = []
    const closed: Array<{ rel: string; saveFirst: boolean }> = []
    const tabs = createFileTabs({
      onSelectTab: (rel) => {
        selected.push(rel)
        tabs.setActiveTab(rel)
      },
      onCloseTab: async (rel, opts) => {
        closed.push({ rel, saveFirst: opts.saveFirst })
        if (opts.saveFirst) tabs.setDirtyFiles(new Set())
      }
    })
    doc.body.append(tabs.element as unknown as MockElement)
    tabs.setPrimaryRel('main.tex')
    tabs.setProjectFiles([
      { rel: 'main.tex', name: 'main.tex', category: 'tex', size: 100, mtimeMs: 1, editable: true },
      { rel: 'references.bib', name: 'references.bib', category: 'bib', size: 50, mtimeMs: 1, editable: true },
      { rel: 'sections/method.tex', name: 'method.tex', category: 'tex', size: 80, mtimeMs: 1, editable: true }
    ])
    // Multi-file project shows tab strip immediately even with 1 open tab
    assert.equal((tabs.element as unknown as MockElement).hidden, false)

    // Open references.bib via '+' quick-open button
    const addBtn = (tabs.element as unknown as MockElement).querySelector('.lt-file-tabs-add')!
    addBtn.click()
    const pickerItems = doc.body.querySelectorAll('.lt-file-tabs-picker-item')
    const bibItem = pickerItems.find((el) => el.textContent.includes('references.bib'))!
    bibItem.click()
    assert.deepEqual(selected, ['references.bib'])
    assert.deepEqual(tabs.getOpenTabs(), ['main.tex', 'references.bib'])

    // Mark references.bib dirty -> closing prompts Save & Close / Discard
    tabs.setDirtyFiles(new Set(['references.bib']))
    const closeBtn = (tabs.element as unknown as MockElement).querySelector('.lt-file-tab-close')!
    closeBtn.click()
    const confirmEl = doc.body.querySelector('.lt-file-tabs-confirm')
    assert.ok(confirmEl, 'closing dirty tab must open Save & Close confirmation')
    const saveCloseBtn = confirmEl!.querySelectorAll('button').find((b) => b.textContent.includes('Save & Close'))!
    saveCloseBtn.click()
    await new Promise((r) => setTimeout(r, 0))
    assert.deepEqual(closed, [{ rel: 'references.bib', saveFirst: true }])
    assert.deepEqual(tabs.getOpenTabs(), ['main.tex'])

    tabs.destroy()
  })
)

test(
  'ADD-5: askAgentModal disables send button when prompt is empty or whitespace and enables when non-empty',
  withMockDom(async ({ doc }) => {
    setUiLocale('en')
    let submitted = 0
    const modal = createAskAgentModal({
      loadTargets: async () => ({ isRemoteEnvironment: false, running: [], installed: [] }),
      onSubmit: async () => {
        submitted += 1
      }
    })
    await modal.open({ file: 'main.tex', startLine: 1, endLine: 2, selectedText: 'hello' })

    const sendBtn = doc.body.querySelector('.lt-primary-btn') as unknown as MockElement
    const textarea = doc.body.querySelector('.lt-textarea') as unknown as MockElement
    assert.ok(sendBtn && textarea)
    assert.equal(sendBtn.disabled, true, 'empty prompt disables send button')

    textarea.value = '   \n\t  '
    textarea.dispatchEvent({ type: 'input' })
    assert.equal(sendBtn.disabled, true, 'whitespace-only prompt keeps send button disabled')

    const preset = doc.body.querySelector('.lt-ask-agent-presets button') as unknown as MockElement
    preset.click()
    assert.equal(sendBtn.disabled, false, 'clicking preset populates prompt and enables send button')

    textarea.value = ''
    textarea.dispatchEvent({ type: 'input' })
    assert.equal(sendBtn.disabled, true, 'clearing prompt disables send button again')

    textarea.value = 'Tighten prose'
    textarea.dispatchEvent({ type: 'input' })
    assert.equal(sendBtn.disabled, false)
    sendBtn.click()
    await new Promise((r) => setTimeout(r, 0))
    assert.equal(submitted, 1)
    modal.destroy()
  })
)

test(
  'UX-4 & ADD-3: reviewDrawer Push Preflight keeps dialog open on push failure, refreshes expired preflight, and shows Pull/Merge & Setup CTAs',
  withMockDom(async ({ doc }) => {
    setUiLocale('en')
    let mergeClicks = 0
    let wizardClicks = 0
    let pushCalls = 0
    const drawer = createReviewDrawer({
      onRefreshGitLog: async () => {},
      onLoadGitDiff: async () => {},
      onGenerateVisualDiffPdf: async () => {},
      onRefreshOverleafStatus: async () => {},
      onOpenMerge: async () => {
        mergeClicks += 1
      },
      onOpenCollabWizard: () => {
        wizardClicks += 1
      },
      onExecutePush: async (preflightId) => {
        pushCalls += 1
        if (preflightId === 'pf-expired') {
          return {
            ok: false,
            message: 'HEAD changed since preflight',
            refreshedPreflight: {
              preflightId: 'pf-fresh',
              expiresAt: Date.now() + 60_000,
              target: { remote: 'overleaf', branch: 'master', kind: 'overleaf' },
              commits: 1,
              behind: 0,
              risk: 'low',
              reasons: ['1 commit ready'],
              files: [],
              affectedExternalThreads: []
            }
          }
        }
        return { ok: false, message: 'Overleaf 401 unauthorized', authError: true }
      }
    })
    doc.body.append(drawer.element as unknown as MockElement)

    // 1. Blocked with behind > 0 -> inline Pull / Merge… CTA
    drawer.openPushPreflightDialog({
      preflightId: 'pf-behind',
      expiresAt: Date.now() + 60_000,
      target: { remote: 'overleaf', branch: 'master', kind: 'overleaf' },
      commits: 1,
      behind: 2,
      risk: 'low',
      reasons: [],
      files: [],
      affectedExternalThreads: [],
      blocked: 'Remote has 2 newer commits'
    })
    let dialog = drawer.element.querySelector('.lt-push-preflight-dialog') as unknown as MockElement
    assert.ok(dialog)
    const pullMergeCta = Array.from(dialog.querySelectorAll('button')).find((b) =>
      b.textContent.includes('Pull / Merge')
    )
    assert.ok(pullMergeCta, 'blocked behind > 0 must render inline Pull / Merge CTA')
    pullMergeCta.click()
    assert.equal(mergeClicks, 1)

    // 2. Expired preflightId -> keeps dialog open and refreshes to pf-fresh, then authError -> Open Setup CTA
    drawer.openPushPreflightDialog({
      preflightId: 'pf-expired',
      expiresAt: Date.now() + 60_000,
      target: { remote: 'overleaf', branch: 'master', kind: 'overleaf' },
      commits: 1,
      behind: 0,
      risk: 'low',
      reasons: [],
      files: [],
      affectedExternalThreads: []
    })
    dialog = drawer.element.querySelector('.lt-push-preflight-dialog') as unknown as MockElement
    const pushBtn1 = Array.from(dialog.querySelectorAll('button')).find((b) => b.textContent.includes('Push anyway'))!
    pushBtn1.click()
    await new Promise((r) => setTimeout(r, 0))
    assert.equal(pushCalls, 1)

    const refreshedDialog = drawer.element.querySelector('.lt-push-preflight-dialog') as unknown as MockElement
    assert.ok(refreshedDialog, 'dialog stays open with refreshed preflight')
    const statusAfterRefresh = refreshedDialog.querySelector('.lt-drawer-dialog-footer .lt-inline-status') as unknown as MockElement
    assert.match(statusAfterRefresh.textContent, /HEAD changed since preflight/)

    const pushBtn2 = Array.from(refreshedDialog.querySelectorAll('button')).find((b) =>
      b.textContent.includes('Push anyway')
    )!
    pushBtn2.click()
    await new Promise((r) => setTimeout(r, 0))
    assert.equal(pushCalls, 2)

    const footerStatus = refreshedDialog.querySelector('.lt-drawer-dialog-footer .lt-inline-status') as unknown as MockElement
    assert.equal(footerStatus.hidden, false, 'dialog stays open on push failure')
    assert.match(footerStatus.textContent, /401 unauthorized/)
    const setupCta = Array.from(footerStatus.querySelectorAll('button')).find((b) =>
      b.textContent.includes('Open Setup')
    )
    assert.ok(setupCta, 'authError renders inline Open Setup CTA')
    setupCta.click()
    assert.equal(wizardClicks, 1)

    drawer.destroy()
  })
)

test(
  'UX-6: CollabBadge and ReviewDrawer guard async buttons against rapid double-clicks',
  withMockDom(async ({ doc }) => {
    setUiLocale('en')
    let pullCalls = 0
    let releasePull!: () => void
    const badge = createCollabBadge({
      onSetOverride: async () => {},
      onSetSharing: async () => {},
      onFetch: async () => {},
      onPull: () =>
        new Promise<void>((resolve) => {
          pullCalls += 1
          releasePull = resolve
        }),
      onRequestPush: async () => {},
      onCommitReview: async () => {},
      onMigrateReview: async () => {},
      onOpenWizard: () => {}
    })
    doc.body.append(badge.element as unknown as MockElement)
    badge.setStatus({
      projectDir: '/paper',
      isRemoteWorkspace: false,
      isGitRepo: true,
      branch: 'main',
      head: 'abc1234',
      detected: 'overleaf',
      effective: 'overleaf',
      override: 'auto',
      provider: null,
      readiness: 'ready',
      reason: 'Overleaf remote',
      inMerge: false,
      capabilities: ['sync'],
      remotes: [],
      overleaf: null,
      github: null,
      review: { layout: 'v2', sharing: 'private', tracked: false, uncommitted: 0 },
      outbox: { pending: 0, needsPush: 0, failed: 0 },
      setup: [],
      sync: { remote: 'origin', localBranch: 'main', remoteBranch: 'master', ahead: 0, behind: 1, fetchedAt: Date.now(), stale: false },
      checkedAt: Date.now()
    })

    const pill = badge.element.querySelector('.lt-collab-pill') as unknown as MockElement
    pill.click()
    const pullBtn = Array.from(doc.body.querySelectorAll('.lt-collab-popover button')).find(
      (b) => b.textContent === 'Pull'
    )!
    assert.ok(pullBtn)
    pullBtn.click()
    pullBtn.click()
    pullBtn.click()
    await Promise.resolve()
    assert.equal(pullCalls, 1, 'rapid triple-click on Pull must invoke onPull only once')
    assert.equal(pullBtn.disabled, true)
    releasePull()
    await new Promise((r) => setTimeout(r, 0))
    assert.equal(pullBtn.disabled, false)
    badge.destroy()
  })
)

test(
  'UX-7: opening any floating popup in Toolbar, CollabBadge, or PdfPane dismisses others',
  withMockDom(({ doc }) => {
    setUiLocale('en')
    const prevResizeObserver = (globalThis as { ResizeObserver?: unknown }).ResizeObserver
    const prevIntersectionObserver = (globalThis as { IntersectionObserver?: unknown }).IntersectionObserver
    class MockObserver {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
    ;(globalThis as { ResizeObserver?: unknown }).ResizeObserver = MockObserver
    ;(globalThis as { IntersectionObserver?: unknown }).IntersectionObserver = MockObserver

    try {
      const app = doc.createElement('div')
      app.className = 'lt-app'
      doc.body.append(app)

      const badge = createCollabBadge({
        onSetOverride: async () => {},
        onSetSharing: async () => {},
        onFetch: async () => {},
        onPull: async () => {},
        onRequestPush: async () => {},
        onCommitReview: async () => {},
        onMigrateReview: async () => {},
        onOpenWizard: () => {}
      })
      badge.setStatus({
        projectDir: '/paper',
        isRemoteWorkspace: false,
        isGitRepo: true,
        branch: 'main',
        head: 'abc',
        detected: 'personal',
        effective: 'personal',
        override: 'auto',
        provider: null,
        readiness: 'ready',
        reason: 'Personal',
        inMerge: false,
        capabilities: [],
        remotes: [],
        overleaf: null,
        github: null,
        sync: null,
        review: { layout: 'v2', sharing: 'private', tracked: false, uncommitted: 0 },
        outbox: { pending: 0, needsPush: 0, failed: 0 },
        setup: [],
        checkedAt: Date.now()
      })

      const toolbar = createToolbar({
        onModeChange: () => {},
        onFormat: () => {},
        onToggleFiles: () => {},
        onTogglePdf: () => {},
        onToggleDiagnostics: () => {},
        onToggleReview: () => {},
        onCompile: () => {}
      })
      toolbar.setCollabElement(badge.element)

      const pdfPane = createPdfPane({})
      app.append(
        toolbar.element as unknown as MockElement,
        toolbar.editorBar as unknown as MockElement,
        pdfPane.element as unknown as MockElement
      )

      const insertBtn = toolbar.editorBar.querySelector('.lt-insert-btn') as unknown as MockElement
      assert.ok(insertBtn)
      insertBtn.click()
      const insertMenu = app.querySelector('.lt-insert-menu') as unknown as MockElement
      assert.ok(insertMenu)
      assert.equal(insertMenu.hidden, false, 'Toolbar insert menu opened')

      const collabPill = badge.element.querySelector('.lt-collab-pill') as unknown as MockElement
      collabPill.click()
      const collabPopover = app.querySelector('.lt-collab-popover') as unknown as MockElement
      assert.ok(collabPopover)
      assert.equal(collabPopover.hidden, false, 'CollabBadge popover opened')
      assert.equal(insertMenu.hidden, true, 'Toolbar insert menu must close when CollabBadge opens')

      const outlineBtn = Array.from(pdfPane.element.querySelectorAll('button')).find(
        (b) => b.getAttribute('aria-label') === 'Outline'
      )!
      assert.ok(outlineBtn)
      outlineBtn.click()
      const outlinePop = pdfPane.element.querySelector('.lt-outline-popover') as unknown as MockElement
      assert.ok(outlinePop)
      assert.equal(outlinePop.hidden, false, 'PdfPane outline popover opened')
      assert.equal(collabPopover.hidden, true, 'CollabBadge popover must close when PdfPane outline opens')

      const moreBtn = toolbar.element.querySelector('.lt-more-btn') as unknown as MockElement
      moreBtn.click()
      const overflowMenu = app.querySelector('.lt-overflow-menu') as unknown as MockElement
      assert.ok(overflowMenu)
      assert.equal(overflowMenu.hidden, false, 'Toolbar overflow menu opened')
      assert.equal(outlinePop.hidden, true, 'PdfPane outline popover must close when Toolbar overflow opens')

      badge.destroy()
      toolbar.destroy()
      pdfPane.destroy()
    } finally {
      ;(globalThis as { ResizeObserver?: unknown }).ResizeObserver = prevResizeObserver
      ;(globalThis as { IntersectionObserver?: unknown }).IntersectionObserver = prevIntersectionObserver
    }
  })
)

test(
  'UX-11 & L7: PdfPane.showToast preserves variant & action CTA, and ctrlKey+wheel zoom burst coalesces',
  withMockDom(async ({ doc }) => {
    setUiLocale('en')
    const prevResizeObserver = (globalThis as { ResizeObserver?: unknown }).ResizeObserver
    const prevIntersectionObserver = (globalThis as { IntersectionObserver?: unknown }).IntersectionObserver
    class MockObserver {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
    ;(globalThis as { ResizeObserver?: unknown }).ResizeObserver = MockObserver
    ;(globalThis as { IntersectionObserver?: unknown }).IntersectionObserver = MockObserver

    try {
      const pane = createPdfPane({})
      doc.body.append(pane.element as unknown as MockElement)

      let actionClicked = 0
      pane.showToast('Auth failed', 'error', {
        actionLabel: 'Open Setup…',
        onAction: () => {
          actionClicked += 1
        }
      })
      const toast = pane.element.querySelector('.lt-toast') as unknown as MockElement
      assert.ok(toast)
      assert.equal(toast.classList.contains('lt-toast-error'), true)
      const actionBtn = toast.querySelector('.lt-toast-action') as unknown as MockElement
      assert.ok(actionBtn)
      actionBtn.click()
      assert.equal(actionClicked, 1)

      // Rapid wheel burst updates zoom label preview immediately and coalesces commit
      const viewer = pane.element.querySelector('.lt-pdf-viewer') as unknown as MockElement
      const zoomBtn = pane.element.querySelector('.lt-zoom-btn') as unknown as MockElement
      for (let i = 0; i < 6; i += 1) {
        viewer.dispatchEvent({ type: 'wheel', ctrlKey: true, metaKey: false, deltaY: -120 })
      }
      assert.match(zoomBtn.textContent, /%$/, 'zoom preview label updates during wheel burst')
      const previewText = zoomBtn.textContent
      assert.notEqual(previewText, '100%', 'wheel burst previews zoomed percentage > 100%')
      await new Promise((r) => setTimeout(r, 130))
      assert.equal(zoomBtn.textContent, '100%', 'after debounce timer fires, zoom commits via rescale once')
      pane.destroy()
    } finally {
      ;(globalThis as { ResizeObserver?: unknown }).ResizeObserver = prevResizeObserver
      ;(globalThis as { IntersectionObserver?: unknown }).IntersectionObserver = prevIntersectionObserver
    }
  })
)

test(
  'UX-2: CiteModal searchInput ignores Mod+Enter and only inserts on unmodified Enter',
  withMockDom(async ({ doc }) => {
    setUiLocale('en')
    const inserted: string[] = []
    const modal = createCiteModal({
      getEntries: () => [{ key: 'knuth84', title: 'The TeXbook', author: 'Knuth', year: '1984' }],
      onInsertCitation: (key) => { inserted.push(key) }
    })
    modal.open()
    const input = doc.body.querySelector('.lt-cite-search-input') as unknown as MockElement
    assert.ok(input)

    input.dispatchEvent({ type: 'keydown', key: 'Enter', metaKey: true, ctrlKey: false, altKey: false })
    input.dispatchEvent({ type: 'keydown', key: 'Enter', metaKey: false, ctrlKey: true, altKey: false })
    await new Promise((r) => setTimeout(r, 0))
    assert.deepEqual(inserted, [], 'Mod+Enter inside CiteModal searchInput must not insert citation')
    assert.equal(modal.isOpen(), true, 'CiteModal remains open on Mod+Enter')

    input.dispatchEvent({ type: 'keydown', key: 'Enter', metaKey: false, ctrlKey: false, altKey: false })
    await new Promise((r) => setTimeout(r, 0))
    assert.deepEqual(inserted, ['knuth84'])
    assert.equal(modal.isOpen(), false)
    modal.destroy()
  })
)

test(
  'UX-6: CollabBadge re-enables live popover buttons after setStatus() re-renders mid-flight',
  withMockDom(async ({ doc }) => {
    setUiLocale('en')
    let pullCalls = 0
    let releasePull!: () => void
    const baseStatus = {
      projectDir: '/paper',
      isRemoteWorkspace: false,
      isGitRepo: true,
      branch: 'main',
      head: 'abc1234',
      detected: 'overleaf' as const,
      effective: 'overleaf' as const,
      override: 'auto' as const,
      provider: null,
      readiness: 'ready' as const,
      reason: 'Overleaf remote',
      inMerge: false,
      capabilities: ['sync' as const],
      remotes: [],
      overleaf: null,
      github: null,
      review: { layout: 'v2' as const, sharing: 'private' as const, tracked: false, uncommitted: 0 },
      outbox: { pending: 0, needsPush: 0, failed: 0 },
      setup: [],
      sync: { remote: 'origin', localBranch: 'main', remoteBranch: 'master', ahead: 0, behind: 1, fetchedAt: Date.now(), stale: false },
      checkedAt: Date.now()
    }

    const badge = createCollabBadge({
      onSetOverride: async () => {},
      onSetSharing: async () => {},
      onFetch: async () => {},
      onPull: () =>
        new Promise<void>((resolve) => {
          pullCalls += 1
          // Simulate real handler calling badge.setStatus(...) mid-flight while popover is open
          badge.setStatus({
            ...baseStatus,
            sync: { ...baseStatus.sync, behind: 0 }
          })
          releasePull = resolve
        }),
      onRequestPush: async () => {},
      onCommitReview: async () => {},
      onMigrateReview: async () => {},
      onOpenWizard: () => {}
    })
    doc.body.append(badge.element as unknown as MockElement)
    badge.setStatus(baseStatus)

    const pill = badge.element.querySelector('.lt-collab-pill') as unknown as MockElement
    pill.click()

    const pullBtn1 = Array.from(doc.body.querySelectorAll('.lt-collab-popover button')).find(
      (b) => b.textContent === 'Pull'
    )!
    assert.ok(pullBtn1)
    pullBtn1.focus()
    pullBtn1.click()
    await Promise.resolve()

    // While in flight, the re-rendered Pull button in the open popover must be disabled
    const pullBtnMidFlight = Array.from(doc.body.querySelectorAll('.lt-collab-popover button')).find(
      (b) => b.textContent === 'Pull'
    )!
    assert.ok(pullBtnMidFlight)
    assert.notEqual(pullBtnMidFlight, pullBtn1, 'setStatus replaced the button element during flight')
    assert.equal(pullBtnMidFlight.disabled, true, 'replacement button stays disabled while in flight')

    // Once onPull resolves, the live button in the open popover must be re-enabled and clickable again
    releasePull()
    await new Promise((r) => setTimeout(r, 0))
    const pullBtnAfter = Array.from(doc.body.querySelectorAll('.lt-collab-popover button')).find(
      (b) => b.textContent === 'Pull'
    )!
    assert.ok(pullBtnAfter)
    assert.equal(pullBtnAfter.disabled, false, 'live Pull button must be re-enabled after mid-flight setStatus')

    pullBtnAfter.click()
    await Promise.resolve()
    assert.equal(pullCalls, 2, 'live Pull button is clickable again without closing/reopening popover')
    releasePull()
    await new Promise((r) => setTimeout(r, 0))
    badge.destroy()
  })
)

test(
  'toolbar exposes clickable comment, smart auto-indent toggle, and edit tools menu in both Visual and Code modes',
  withMockDom(({ doc }) => {
    setUiLocale('en')
    const editActions: string[] = []
    const smartIndentStates: boolean[] = []
    const app = doc.createElement('div')
    app.className = 'lt-app'
    doc.body.append(app)

    const toolbar = createToolbar({
      onModeChange: () => {},
      onFormat: () => {},
      onToggleFiles: () => {},
      onTogglePdf: () => {},
      onToggleDiagnostics: () => {},
      onToggleReview: () => {},
      onCompile: () => {},
      onEditAction: (a) => editActions.push(a),
      onToggleSmartIndent: (on) => smartIndentStates.push(on)
    })
    app.append(toolbar.element as unknown as MockElement)
    app.append(toolbar.editorBar as unknown as MockElement)

    const commentBtn = toolbar.editorBar.querySelector('.lt-comment-toggle-btn') as unknown as MockElement
    const smartIndentBtn = toolbar.editorBar.querySelector('.lt-smart-indent-btn') as unknown as MockElement
    const editMenuBtn = toolbar.editorBar.querySelector('.lt-edit-menu-btn') as unknown as MockElement
    const editGroup = toolbar.editorBar.querySelector('.lt-edit-tools-group') as unknown as MockElement
    assert.ok(commentBtn && smartIndentBtn && editMenuBtn && editGroup)

    // Clicking % fires toggle-comment
    commentBtn.click()
    assert.deepEqual(editActions, ['toggle-comment'])

    // Clicking Smart Auto-Indent toggles ON -> OFF -> ON and updates aria-pressed & .is-pressed
    assert.equal(smartIndentBtn.getAttribute('aria-pressed'), 'true')
    smartIndentBtn.click()
    assert.equal(smartIndentBtn.getAttribute('aria-pressed'), 'false')
    assert.equal(smartIndentBtn.classList.contains('is-pressed'), false)
    assert.deepEqual(smartIndentStates, [false])

    // Opening Edit & Format menu exposes clickable items with shortcuts
    editMenuBtn.click()
    const menu = app.querySelector('.lt-edit-tools-menu') as unknown as MockElement
    assert.ok(menu && menu.hidden === false)
    const menuBtns = Array.from(menu.querySelectorAll('button'))
    const wrapBtn = menuBtns.find((b) => b.dataset.editAction === 'wrap-env')
    const alignBtn = menuBtns.find((b) => b.dataset.editAction === 'align-table')
    const reindentBtn = menuBtns.find((b) => b.dataset.editAction === 'reindent')
    assert.ok(wrapBtn && alignBtn && reindentBtn)
    wrapBtn.click()
    assert.deepEqual(editActions, ['toggle-comment', 'wrap-env'])
    assert.equal(menu.hidden, true)

    // Switching to Code mode hides visual formatting (B/I/Σ/Ω/+) but keeps Edit Tools visible
    toolbar.setMode('code')
    const fmtGroup = toolbar.editorBar.querySelector('.lt-format-group') as unknown as MockElement
    assert.equal(fmtGroup.hidden, true)
    assert.equal(editGroup.hidden, false)
    commentBtn.click()
    assert.deepEqual(editActions, ['toggle-comment', 'wrap-env', 'toggle-comment'])

    toolbar.destroy()
  })
)
