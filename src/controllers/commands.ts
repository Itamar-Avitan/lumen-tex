import type { EditorView } from '@codemirror/view'
import { uiText } from '../i18n/index'
import type { BuildSnapshot, Issue } from '../protocol'
import { formatShortcut, isEditableEventTarget, matchesShortcut } from '../shortcuts'
import type { PaletteAction } from '../ui/palette'
import type { PdfPaneController } from '../ui/pdf-pane'
import type { EditAction, FormatAction } from '../ui/toolbar'

export interface CommandsDeps {
  compileNow: () => Promise<void>
  syncForward: () => Promise<void>
  togglePdf: () => void
  toggleMode?: () => void
  toggleSidebar: () => void
  openOutlineTab: () => void
  toggleFocusMode: () => void
  stepEditorZoom?: (direction: 1 | -1) => void
  resetEditorZoom?: () => void
  isFocusModeActive?: () => boolean
  exitFocusMode?: () => void
  toggleSuggesting: () => void
  toggleSpellcheck: () => void
  toggleAssistant?: () => void
  editInstructions?: () => void
  toggleSmartIndent?: () => void
  toggleQuietDiagnostics?: () => void
  toggleDraftMode?: () => void
  runEditAction?: (action: EditAction) => void
  setPdf2Up: (enabled: boolean) => void
  isPdf2Up: () => boolean
  setPdfFitPage: () => void
  openTemplateModal: () => void
  openBundleModal: () => void
  openPalette: (initialQuery?: string) => void
  openShortcutsModal: () => void
  openDiagnosticsDrawer: () => void
  stepIssue: (direction: 1 | -1) => Issue | null
  openReviewRail: () => void
  openReviewComposer: (mode: 'comment' | 'suggestion') => void
  stepReviewItem: (direction: 1 | -1) => boolean
  acceptNextTracked: () => Promise<boolean> | boolean
  rejectNextTracked: () => Promise<boolean> | boolean
  jumpToNextAgentEdit: () => Promise<boolean>
  acceptAllAgentEdits: () => Promise<void>
  openAskAgentForSelection: () => void
  openCollabWizard: () => Promise<void>
  refreshCollabStatus: () => Promise<void>
  openIgnoreModal: () => Promise<void>
  runPreflight: () => Promise<void>
  openCiteModal?: () => void
  openSshSetup?: () => Promise<void> | void
  pickFromZotero: () => Promise<void>
  openBeamerPresenter: () => Promise<void>
  runFormatAction: (action: FormatAction) => void
  saveActiveFile: () => Promise<void>
  getPdfPane: () => PdfPaneController | null
  getPdfSlotEl: () => HTMLElement
  getActiveView: () => EditorView
  showToast: (message: string, variant?: 'info' | 'success' | 'error') => void
}

export function buildPaletteActions(deps: CommandsDeps): PaletteAction[] {
  return [
    {
      id: 'compile',
      title: uiText('compile'),
      shortcut: formatShortcut('compile'),
      keywords: ['build', 'latex', 'pdf', 'recompile'],
      run: () => void deps.compileNow()
    },
    {
      id: 'sync-forward',
      title: uiText('paletteSyncForward'),
      shortcut: formatShortcut('sync-forward'),
      keywords: ['synctex', 'jump', 'pdf'],
      run: () => void deps.syncForward()
    },
    {
      id: 'next-issue',
      title: uiText('nextIssueLabel'),
      shortcut: formatShortcut('next-issue'),
      keywords: ['error', 'warning', 'diagnostic', 'f8'],
      run: () => {
        if (!deps.stepIssue(1)) deps.showToast(uiText('noIssues'), 'info')
      }
    },
    {
      id: 'prev-issue',
      title: uiText('prevIssueLabel'),
      shortcut: formatShortcut('prev-issue'),
      keywords: ['error', 'warning', 'diagnostic', 'f8'],
      run: () => {
        if (!deps.stepIssue(-1)) deps.showToast(uiText('noIssues'), 'info')
      }
    },
    {
      id: 'toggle-pdf',
      title: uiText('togglePdfTitle'),
      shortcut: formatShortcut('toggle-pdf'),
      keywords: ['pdf', 'pane', 'view'],
      run: () => deps.togglePdf()
    },
    {
      id: 'pdf-2up',
      title: uiText('pdfTwoUp'),
      keywords: ['two', 'pages', 'spread', 'layout'],
      run: () => deps.setPdf2Up(!deps.isPdf2Up())
    },
    {
      id: 'pdf-fit-page',
      title: uiText('pdfFitPage'),
      keywords: ['zoom', 'fit', 'page'],
      run: () => deps.setPdfFitPage()
    },
    {
      id: 'toggle-sidebar',
      title: uiText('paletteOpenFiles'),
      keywords: ['files', 'sidebar', 'tree'],
      run: () => deps.toggleSidebar()
    },
    {
      id: 'open-outline',
      title: uiText('outlineTab'),
      keywords: ['sections', 'chapters', 'toc', 'outline'],
      run: () => deps.openOutlineTab()
    },
    {
      id: 'toggle-focus',
      title: uiText('focusModeTitle'),
      shortcut: formatShortcut('toggle-focus'),
      keywords: ['focus', 'zen', 'distraction'],
      run: () => deps.toggleFocusMode()
    },
    ...(deps.stepEditorZoom
      ? [
          {
            id: 'editor-zoom-in',
            title: uiText('editorZoomIn'),
            keywords: ['zoom', 'font', 'size', 'bigger', 'larger', 'text', 'scale'],
            run: () => deps.stepEditorZoom?.(1)
          },
          {
            id: 'editor-zoom-out',
            title: uiText('editorZoomOut'),
            keywords: ['zoom', 'font', 'size', 'smaller', 'text', 'scale'],
            run: () => deps.stepEditorZoom?.(-1)
          }
        ]
      : []),
    ...(deps.resetEditorZoom
      ? [
          {
            id: 'editor-zoom-reset',
            title: uiText('editorZoomReset'),
            keywords: ['zoom', 'font', 'size', 'reset', 'default', '100%', 'text', 'scale'],
            run: () => deps.resetEditorZoom?.()
          }
        ]
      : []),
    {
      id: 'toggle-spellcheck',
      title: uiText('spellcheckToggle'),
      keywords: ['spell', 'grammar', 'check'],
      run: () => deps.toggleSpellcheck()
    },
    ...(deps.toggleMode
      ? [
          {
            id: 'toggle-mode',
            title: `${uiText('visual')} / ${uiText('code')}`,
            shortcut: formatShortcut('toggle-mode'),
            keywords: ['mode', 'visual', 'code', 'source', 'switch'],
            run: () => deps.toggleMode?.()
          }
        ]
      : []),
    ...(deps.toggleQuietDiagnostics
      ? [
          {
            id: 'toggle-quiet-diagnostics',
            title: uiText('quietDiagnosticsToggle'),
            keywords: ['quiet', 'hide', 'suppress', 'errors', 'warnings', 'focus', 'distraction', 'underline'],
            run: () => deps.toggleQuietDiagnostics?.()
          }
        ]
      : []),
    ...(deps.toggleSmartIndent
      ? [
          {
            id: 'toggle-smart-indent',
            title: uiText('smartIndentToggle'),
            keywords: ['indent', 'auto', 'smart', 'item', 'list', 'enter', 'format'],
            run: () => deps.toggleSmartIndent?.()
          }
        ]
      : []),
    ...(deps.runEditAction
      ? [
          {
            id: 'edit-toggle-comment',
            title: uiText('editToggleComment'),
            shortcut: formatShortcut('toggle-comment'),
            keywords: ['comment', 'uncomment', '%', 'percent', 'line'],
            run: () => deps.runEditAction?.('toggle-comment')
          },
          {
            id: 'edit-indent',
            title: uiText('editIndentLines'),
            shortcut: formatShortcut('indent-more'),
            keywords: ['indent', 'tab', 'shift', 'right'],
            run: () => deps.runEditAction?.('indent')
          },
          {
            id: 'edit-outdent',
            title: uiText('editOutdentLines'),
            shortcut: formatShortcut('indent-less'),
            keywords: ['outdent', 'dedent', 'unindent', 'shift', 'left'],
            run: () => deps.runEditAction?.('outdent')
          },
          {
            id: 'edit-reindent',
            title: uiText('editReindent'),
            shortcut: formatShortcut('reindent-selection'),
            keywords: ['reindent', 'format', 'indent', 'environment', 'clean'],
            run: () => deps.runEditAction?.('reindent')
          },
          {
            id: 'edit-wrap-env',
            title: uiText('editWrapEnvironment'),
            shortcut: formatShortcut('wrap-environment'),
            keywords: ['wrap', 'begin', 'end', 'environment', 'block'],
            run: () => deps.runEditAction?.('wrap-env')
          },
          {
            id: 'edit-align-table',
            title: uiText('editAlignTable'),
            shortcut: formatShortcut('align-table'),
            keywords: ['align', 'table', 'tabular', 'columns', 'ampersand', '&'],
            run: () => deps.runEditAction?.('align-table')
          },
          {
            id: 'edit-bullet-list',
            title: uiText('insertBulletList'),
            keywords: ['itemize', 'bullet', 'list', 'item'],
            run: () => deps.runEditAction?.('bullet-list')
          },
          {
            id: 'edit-numbered-list',
            title: uiText('insertNumberedList'),
            keywords: ['enumerate', 'numbered', 'ordered', 'list', 'item'],
            run: () => deps.runEditAction?.('numbered-list')
          },
          {
            id: 'edit-move-up',
            title: uiText('editMoveLineUp'),
            shortcut: formatShortcut('move-line-up'),
            keywords: ['move', 'line', 'up', 'swap'],
            run: () => deps.runEditAction?.('move-line-up')
          },
          {
            id: 'edit-move-down',
            title: uiText('editMoveLineDown'),
            shortcut: formatShortcut('move-line-down'),
            keywords: ['move', 'line', 'down', 'swap'],
            run: () => deps.runEditAction?.('move-line-down')
          },
          {
            id: 'edit-duplicate-line',
            title: uiText('editDuplicateLine'),
            shortcut: formatShortcut('copy-line-down'),
            keywords: ['duplicate', 'copy', 'line'],
            run: () => deps.runEditAction?.('duplicate-line')
          },
          {
            id: 'edit-delete-line',
            title: uiText('editDeleteLine'),
            shortcut: formatShortcut('delete-line'),
            keywords: ['delete', 'remove', 'line'],
            run: () => deps.runEditAction?.('delete-line')
          }
        ]
      : []),
    ...(deps.toggleDraftMode
      ? [
          {
            id: 'toggle-draft-mode',
            title: uiText('draftModeToggle'),
            keywords: ['draft', 'fast', 'figures', 'images', 'speed', 'compile'],
            run: () => deps.toggleDraftMode?.()
          }
        ]
      : []),
    {
      id: 'new-from-template',
      title: uiText('newFromTemplate'),
      keywords: ['template', 'article', 'beamer', 'ieee', 'letter', 'conference'],
      run: () => deps.openTemplateModal()
    },
    {
      id: 'export-bundle',
      title: uiText('exportBundleTitle'),
      keywords: ['zip', 'archive', 'submission', 'arxiv', 'download', 'bundle'],
      run: () => deps.openBundleModal()
    },
    {
      id: 'diagnostics',
      title: uiText('paletteOpenErrors'),
      keywords: ['errors', 'warnings', 'diagnostics'],
      run: () => deps.openDiagnosticsDrawer()
    },
    {
      id: 'preflight',
      title: uiText('preflightRun'),
      keywords: ['venue', 'anonymity', 'camera', 'submission'],
      run: () => void deps.runPreflight()
    },
    {
      id: 'cite-anything',
      title: uiText('paletteCiteAnything'),
      keywords: ['zotero', 'bib', 'doi', 'arxiv', 'openreview', 'reference', 'citation'],
      run: () => {
        if (deps.openCiteModal) deps.openCiteModal()
        else void deps.pickFromZotero()
      }
    },
    ...(deps.openSshSetup
      ? [
          {
            id: 'configure-ssh',
            title: uiText('configureSshCompile'),
            keywords: ['ssh', 'remote', 'compile', 'tex', 'tools'],
            run: () => void deps.openSshSetup?.()
          }
        ]
      : []),
    {
      id: 'beamer-present',
      title: uiText('palettePresentBeamer'),
      keywords: ['slides', 'presenter', 'timer', 'beamer'],
      run: () => void deps.openBeamerPresenter()
    },
    {
      id: 'add-comment',
      title: uiText('paletteAddComment'),
      shortcut: formatShortcut('add-comment'),
      run: () => deps.openReviewComposer('comment')
    },
    {
      id: 'add-suggestion',
      title: uiText('paletteAddSuggestion'),
      shortcut: formatShortcut('add-suggestion'),
      run: () => deps.openReviewComposer('suggestion')
    },
    {
      id: 'toggle-suggesting',
      title: uiText('paletteToggleSuggesting'),
      run: () => deps.toggleSuggesting()
    },
    {
      id: 'next-review',
      title: uiText('reviewAndDiff'),
      shortcut: formatShortcut('next-review-item'),
      run: () => {
        if (!deps.stepReviewItem(1)) deps.showToast(uiText('noReviewItems'), 'info')
      }
    },
    {
      id: 'next-agent-edit',
      title: uiText('paletteNextAgentEdit'),
      keywords: ['agent', 'ai', 'suggestion', 'next'],
      run: async () => {
        const jumped = await deps.jumpToNextAgentEdit()
        if (!jumped) deps.showToast(uiText('paletteNextAgentEditEmpty'), 'info')
      }
    },
    {
      id: 'ask-agent',
      title: uiText('askAgentTitle'),
      shortcut: formatShortcut('ask-agent'),
      keywords: ['agent', 'ai', 'ask', 'fix'],
      run: () => deps.openAskAgentForSelection()
    },
    {
      id: 'toggle-assistant',
      title: uiText('chatToggle'),
      shortcut: formatShortcut('toggle-assistant'),
      keywords: ['chat', 'assistant', 'ai', 'claude', 'codex'],
      run: () => deps.toggleAssistant?.()
    },
    {
      id: 'assistant-instructions',
      title: uiText('chatInstructionsLabel'),
      keywords: ['instructions', 'writing', 'style', 'assistant', 'claude', 'codex'],
      run: () => deps.editInstructions?.()
    },
    {
      id: 'collab-wizard',
      title: uiText('paletteOpenCollab'),
      keywords: ['git', 'github', 'overleaf', 'sync'],
      run: () => void deps.openCollabWizard()
    },
    {
      id: 'ignore-manager',
      title: uiText('ignoreModalTitle'),
      keywords: ['gitignore', 'overleafignore', 'ignore'],
      run: () => void deps.openIgnoreModal()
    },
    {
      id: 'open-review-rail',
      title: uiText('toggleReviewRail'),
      run: () => deps.openReviewRail()
    },
    {
      id: 'shortcuts',
      title: uiText('paletteOpenShortcuts'),
      shortcut: formatShortcut('shortcuts-sheet'),
      run: () => deps.openShortcutsModal()
    },
    {
      id: 'format-bold',
      title: uiText('boldTitle'),
      shortcut: formatShortcut('bold'),
      run: () => deps.runFormatAction('bold')
    },
    {
      id: 'format-italic',
      title: uiText('italicTitle'),
      shortcut: formatShortcut('italic'),
      run: () => deps.runFormatAction('italic')
    },
    {
      id: 'format-section',
      title: uiText('styleSection'),
      run: () => deps.runFormatAction('section')
    }
  ]
}

function isElementVisible(el: Element): boolean {
  const htmlEl = el as HTMLElement
  if (htmlEl.hidden) return false
  if (typeof htmlEl.closest === 'function' && htmlEl.closest('[hidden]')) return false
  if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function' && typeof Element !== 'undefined' && el instanceof Element) {
    try {
      const style = window.getComputedStyle(el)
      if (style.display === 'none' || style.visibility === 'hidden') return false
    } catch {
      // Ignore in non-browser mocks
    }
  }
  return true
}

function hasVisibleModal(): boolean {
  if (typeof document === 'undefined' || typeof document.querySelectorAll !== 'function') return false
  const modals = document.querySelectorAll('[aria-modal="true"]')
  for (const m of modals) {
    if (isElementVisible(m)) return true
  }
  return false
}

function hasVisibleFloatingPopup(): boolean {
  if (typeof document === 'undefined' || typeof document.querySelectorAll !== 'function') return false
  const popups = document.querySelectorAll(
    '.lt-portal-popup, .lt-collab-popover, .lt-popover, .lt-context-menu, .lt-findbar, .cm-search, .cm-tooltip-autocomplete'
  )
  for (const p of popups) {
    if (isElementVisible(p)) return true
  }
  return false
}

export function createKeyboardController(deps: CommandsDeps): () => void {
  const onWindowKeyDown = (e: KeyboardEvent) => {
    const activeEl = document.activeElement as HTMLElement | null
    const inPdfFindInput = Boolean(activeEl?.closest?.('.lt-pdf-find-input'))
    const isMod = e.metaKey || e.ctrlKey

    if (hasVisibleModal()) {
      if (matchesShortcut(e, 'save')) {
        e.preventDefault()
        e.stopPropagation()
      }
      return
    }

    // Mod-F inside PDF Find input or PDF pane opens/selects PDF Find
    if (isMod && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'f') {
      const pdfSlot = deps.getPdfSlotEl()
      const inPdfPane = inPdfFindInput || Boolean(activeEl && pdfSlot.contains(activeEl))
      if (inPdfPane) {
        e.preventDefault()
        e.stopPropagation()
        deps.getPdfPane()?.openFind()
        return
      }
    }

    // F8 / Shift-F8 cycles diagnostics; Alt-F8 / Shift-Alt-F8 cycles review items
    if (matchesShortcut(e, 'next-issue')) {
      e.preventDefault()
      if (!deps.stepIssue(1)) deps.showToast(uiText('noIssues'), 'info')
      return
    }
    if (matchesShortcut(e, 'prev-issue')) {
      e.preventDefault()
      if (!deps.stepIssue(-1)) deps.showToast(uiText('noIssues'), 'info')
      return
    }

    if (matchesShortcut(e, 'palette')) {
      e.preventDefault()
      deps.openPalette()
      return
    }
    if (matchesShortcut(e, 'compile')) {
      e.preventDefault()
      void deps.compileNow()
      return
    }
    if (matchesShortcut(e, 'sync-forward')) {
      e.preventDefault()
      void deps.syncForward()
      return
    }
    if (matchesShortcut(e, 'toggle-pdf')) {
      e.preventDefault()
      deps.togglePdf()
      return
    }
    if (matchesShortcut(e, 'toggle-focus')) {
      e.preventDefault()
      deps.toggleFocusMode()
      return
    }
    if (matchesShortcut(e, 'shortcuts-sheet')) {
      e.preventDefault()
      deps.openShortcutsModal()
      return
    }
    if (matchesShortcut(e, 'toggle-assistant')) {
      e.preventDefault()
      e.stopPropagation()
      deps.toggleAssistant?.()
      return
    }
    if (matchesShortcut(e, 'ask-agent')) {
      e.preventDefault()
      deps.openAskAgentForSelection()
      return
    }

    if (matchesShortcut(e, 'save')) {
      e.preventDefault()
      e.stopPropagation()
      void deps.saveActiveFile()
      return
    }

    if (isEditableEventTarget(e.target) && !activeEl?.closest?.('.cm-editor')) {
      return
    }

    if (matchesShortcut(e, 'toggle-mode') && deps.toggleMode) {
      e.preventDefault()
      deps.toggleMode()
      return
    }
    if (matchesShortcut(e, 'toggle-suggesting')) {
      e.preventDefault()
      deps.toggleSuggesting()
      return
    }

    if (matchesShortcut(e, 'add-comment')) {
      e.preventDefault()
      deps.openReviewComposer('comment')
      return
    }
    if (matchesShortcut(e, 'add-suggestion')) {
      e.preventDefault()
      deps.openReviewComposer('suggestion')
      return
    }
    if (matchesShortcut(e, 'next-review-item')) {
      e.preventDefault()
      deps.stepReviewItem(1)
      return
    }
    if (matchesShortcut(e, 'prev-review-item')) {
      e.preventDefault()
      deps.stepReviewItem(-1)
    }
  }

  const onWindowKeyDownBubble = (e: KeyboardEvent) => {
    if (
      e.key === 'Escape' &&
      !e.defaultPrevented &&
      deps.isFocusModeActive?.() &&
      !hasVisibleModal() &&
      !hasVisibleFloatingPopup()
    ) {
      e.preventDefault()
      deps.exitFocusMode?.()
    }
  }

  window.addEventListener('keydown', onWindowKeyDown, true)
  window.addEventListener('keydown', onWindowKeyDownBubble, false)
  return () => {
    window.removeEventListener('keydown', onWindowKeyDown, true)
    window.removeEventListener('keydown', onWindowKeyDownBubble, false)
  }
}

export function extractIssuesFromSnapshot(snapshot: BuildSnapshot | null): Issue[] {
  return snapshot?.result?.issues ?? []
}
