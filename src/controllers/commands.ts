import type { EditorView } from '@codemirror/view'
import { uiText } from '../i18n/index'
import type { BuildSnapshot, Issue } from '../protocol'
import { formatShortcut, isEditableEventTarget, matchesShortcut } from '../shortcuts'
import type { PaletteAction } from '../ui/palette'
import type { PdfPaneController } from '../ui/pdf-pane'
import type { FormatAction } from '../ui/toolbar'

export interface CommandsDeps {
  compileNow: () => Promise<void>
  syncForward: () => Promise<void>
  togglePdf: () => void
  toggleSidebar: () => void
  openOutlineTab: () => void
  toggleFocusMode: () => void
  toggleSuggesting: () => void
  toggleSpellcheck: () => void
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
    {
      id: 'toggle-spellcheck',
      title: uiText('spellcheckToggle'),
      keywords: ['spell', 'grammar', 'check'],
      run: () => deps.toggleSpellcheck()
    },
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

export function createKeyboardController(deps: CommandsDeps): () => void {
  const onWindowKeyDown = (e: KeyboardEvent) => {
    const activeEl = document.activeElement as HTMLElement | null
    const inPdfFindInput = Boolean(activeEl?.closest('.lt-pdf-find-input'))
    const isMod = e.metaKey || e.ctrlKey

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
    if (matchesShortcut(e, 'ask-agent')) {
      e.preventDefault()
      deps.openAskAgentForSelection()
      return
    }

    if (isEditableEventTarget(e.target) && !activeEl?.closest('.cm-editor')) {
      return
    }

    if (matchesShortcut(e, 'save')) {
      e.preventDefault()
      e.stopPropagation()
      void deps.saveActiveFile()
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

  window.addEventListener('keydown', onWindowKeyDown, true)
  return () => window.removeEventListener('keydown', onWindowKeyDown, true)
}

export function extractIssuesFromSnapshot(snapshot: BuildSnapshot | null): Issue[] {
  return snapshot?.result?.issues ?? []
}
