// Diff & Sync drawer for Lumen TeX:
// (1) Diff: Git Source Diff & Async Visual Diff PDF (git-latexdiff / latexdiff)
// (2) GitHub PR: PR picker/link/create (incl. whole-document review PR), PR sync, batched Review Publish dialog
// (3) Overleaf: Official Git-Bridge status, token management, and Fetch/Pull/Push with Push Risk Preflight dialog.
import { buildDefaultCommitMessage, type IgnoreScope } from '../ignore-rules'
import { uiText } from '../i18n/index'
import type {
  CollabStatus,
  GitCommitInfo,
  GitDiffFile,
  GithubPrRef,
  PushPreflight,
  ReviewState,
  ReviewSuggestion,
  ReviewThread
} from '../protocol'
import { mountDialogFocusTrap } from './dialog-trap'
import { createIcon } from './icons'

export type ReviewTab = 'diff' | 'github' | 'overleaf' | 'comments' | 'git'

export interface OverleafStatusInfo {
  configured: boolean
  projectId: string | null
  remoteName: string | null
  ahead: number
  behind: number
  hasToken: boolean
  protection: 'os-keyring' | 'unavailable'
  message?: string
}

export interface GithubPublishResultItem {
  itemId: string
  fidelity: 'line' | 'file' | 'conversation' | 'queued-needs-push' | 'failed'
  url?: string
  message?: string
}

export interface PushExecuteResult {
  ok?: boolean
  message?: string
  refreshedPreflight?: PushPreflight
  behind?: number
  authError?: boolean
}

export interface ReviewDrawerOptions {
  // Legacy optional shims (removed in M6 cleanup)
  onAddComment?: (text: string) => Promise<void> | void
  onAddSuggestion?: (proposedText: string, rationale: string) => Promise<void> | void
  onReplyThread?: (threadId: string, text: string) => Promise<void> | void
  onToggleResolveThread?: (threadId: string) => Promise<void> | void
  onDeleteThread?: (threadId: string) => Promise<void> | void
  onAcceptSuggestion?: (suggestionId: string) => Promise<void> | void
  onRejectSuggestion?: (suggestionId: string) => Promise<void> | void
  onDeleteSuggestion?: (suggestionId: string) => Promise<void> | void
  onFocusItem?: (item: ReviewThread | ReviewSuggestion) => void
  onExportReviewNotes?: () => void
  onImportLatexMarkup?: () => void
  getSelectionPreview?: () => string

  // Diff & Visual Diff
  onRefreshGitLog: () => Promise<void> | void
  onLoadGitDiff: (baseRev: string, targetRev: string) => Promise<void> | void
  onGenerateVisualDiffPdf: (baseRev: string, targetRev: string) => Promise<void> | void

  // Overleaf
  onRefreshOverleafStatus: () => Promise<void> | void
  onSaveOverleafSecret?: (key: 'overleaf_git_token', value: string) => Promise<void>
  onClearOverleafSecret?: (key: 'overleaf_git_token') => Promise<void>
  onFetchOverleaf?: () => Promise<void> | void
  onPullOverleaf?: (mode: 'ff-only' | 'merge') => Promise<void> | void
  onOpenMerge?: () => Promise<void> | void
  onOpenCollabWizard?: () => void
  onSetGithubSync?: (enabled: boolean) => Promise<void> | void

  // Push Risk Preflight
  onRequestPushPreflight?: () => Promise<PushPreflight | null> | PushPreflight | null
  onExecutePush?: (preflightId: string, acknowledgeRisk: boolean) => Promise<PushExecuteResult | void> | void
  onCommitAndPush?: (params: {
    paths: string[]
    message: string
    pushAfter: boolean
    acknowledgeRisk: boolean
  }) => Promise<{ ok: boolean; needsReviewPreflight?: PushPreflight; message?: string }>
  onOpenIgnoreManager?: (opts?: { initialScope?: IgnoreScope; addPattern?: string }) => Promise<void> | void
  onExportMarkupBeforePush?: () => Promise<void> | void

  // GitHub PR
  onListGithubPrs?: (opts?: { state?: 'open' | 'all'; mine?: boolean }) => Promise<GithubPrRef[]> | GithubPrRef[]
  onLinkGithubPr?: (number: number | null) => Promise<void> | void
  onCreateGithubPr?: (opts: {
    title: string
    base?: string
    draft?: boolean
    mode?: 'changes' | 'whole-document'
  }) => Promise<void> | void
  onSyncGithubPr?: () => Promise<void> | void
  onPublishGithub?: (opts: {
    itemIds: string[]
    mode: 'review' | 'individual'
  }) => Promise<{ results: GithubPublishResultItem[] } | void>
  onOpenExternalUrl?: (url: string) => void

  onOpenChanged?: (open: boolean) => void
  onClose?: () => void
}

export interface ReviewDrawerController {
  element: HTMLElement
  setOpen(open: boolean): void
  isOpen(): boolean
  setTab(tab: ReviewTab): void
  /** @deprecated Legacy no-op shim; inline composer now lives in Review Rail. */
  openCommentComposer(): void
  /** @deprecated Legacy no-op shim; inline composer now lives in Review Rail. */
  openSuggestionComposer(): void
  /** @deprecated Kept for pre-M6 compat and GitHub Publish item listing. */
  setReviewState(state: ReviewState, driftedIds?: ReadonlySet<string>): void
  setCollabStatus(status: CollabStatus | null): void
  setGithubPrs(prs: GithubPrRef[]): void
  openGithubPublishDialog(items?: { threads?: ReviewThread[]; suggestions?: ReviewSuggestion[] }): void
  openPushPreflightDialog(preflight: PushPreflight, initialErrorMessage?: string): void
  setGitLog(data: { isGitRepo: boolean; branch: string | null; head: string | null; commits: GitCommitInfo[] }): void
  setGitDiff(data: { isGitRepo: boolean; baseRev: string; targetRev: string; files: GitDiffFile[] }): void
  setVisualDiffStatus(status: { state: 'idle' | 'running' | 'ready' | 'failed'; message?: string }): void
  setOverleafStatus(status: OverleafStatusInfo | null): void
  setOverleafMessage(message: string | null, isError?: boolean): void
  setGithubSyncConfig?(opts: { enabled: boolean; pollSeconds: number }): void
  refreshLocale?(): void
  destroy(): void
}

function normalizeTab(tab: ReviewTab): 'diff' | 'github' | 'overleaf' {
  if (tab === 'comments' || tab === 'git' || tab === 'diff') return 'diff'
  return tab
}

export function createReviewDrawer(options: ReviewDrawerOptions): ReviewDrawerController {
  const root = document.createElement('aside')
  root.className = 'lt-review-drawer'
  root.setAttribute('aria-label', uiText('diffAndSync'))
  root.hidden = true

  // ---- Header + Tabs
  const header = document.createElement('div')
  header.className = 'lt-drawer-header'
  const title = document.createElement('span')
  title.className = 'lt-drawer-title'
  title.textContent = uiText('diffAndSync')
  const spacer = document.createElement('span')
  spacer.className = 'lt-spacer'
  const closeBtn = document.createElement('button')
  closeBtn.type = 'button'
  closeBtn.className = 'lt-icon-btn'
  closeBtn.title = uiText('closeNamed', { name: uiText('diffAndSync') })
  closeBtn.setAttribute('aria-label', uiText('closeNamed', { name: uiText('diffAndSync') }))
  closeBtn.append(createIcon('close'))
  closeBtn.addEventListener('click', () => {
    setOpen(false)
    options.onClose?.()
  })
  header.append(title, spacer, closeBtn)

  const tabBar = document.createElement('div')
  tabBar.className = 'lt-tabs'
  tabBar.setAttribute('role', 'tablist')
  tabBar.setAttribute('aria-label', uiText('diffAndSync'))

  const makeTab = (id: 'diff' | 'github' | 'overleaf', label: string, iconName: Parameters<typeof createIcon>[0]) => {
    const btn = document.createElement('button')
    btn.type = 'button'
    btn.className = 'lt-tab-btn'
    btn.setAttribute('role', 'tab')
    btn.setAttribute('aria-selected', 'false')
    btn.dataset.tab = id
    const labelText = document.createTextNode(label)
    btn.append(createIcon(iconName), labelText)
    btn.addEventListener('click', () => setTab(id))
    return { btn, labelText }
  }

  const diffTab = makeTab('diff', uiText('diffTabLabel'), 'diff')
  const githubTab = makeTab('github', uiText('githubTabLabel'), 'github')
  const overleafTab = makeTab('overleaf', uiText('overleafTabLabel'), 'overleaf')
  const diffTabBtn = diffTab.btn
  const githubTabBtn = githubTab.btn
  const overleafTabBtn = overleafTab.btn
  tabBar.append(diffTabBtn, githubTabBtn, overleafTabBtn)

  const body = document.createElement('div')
  body.className = 'lt-review-body'

  // ================================================================== Tab 1: Git & Visual Diff
  const diffPane = document.createElement('div')
  diffPane.className = 'lt-tab-pane'
  diffPane.setAttribute('role', 'tabpanel')

  const gitControls = document.createElement('div')
  gitControls.className = 'lt-git-controls'

  const gitHeaderRow = document.createElement('div')
  gitHeaderRow.className = 'lt-row-between'
  const gitRepoLabel = document.createElement('span')
  gitRepoLabel.className = 'lt-muted'
  gitRepoLabel.textContent = uiText('gitRepoLabel')
  const gitRefreshBtn = document.createElement('button')
  gitRefreshBtn.type = 'button'
  gitRefreshBtn.className = 'lt-btn lt-btn-sm'
  const gitRefreshText = document.createTextNode(uiText('refreshLog'))
  gitRefreshBtn.append(createIcon('refresh'), gitRefreshText)
  gitRefreshBtn.addEventListener('click', () => runGuarded('gitRefresh', gitRefreshBtn, () => options.onRefreshGitLog()))
  gitHeaderRow.append(gitRepoLabel, gitRefreshBtn)

  const revGrid = document.createElement('div')
  revGrid.className = 'lt-rev-grid'

  const baseLabel = document.createElement('label')
  baseLabel.className = 'lt-field-label'
  const baseLabelText = document.createTextNode(uiText('baseRev'))
  const baseSelect = document.createElement('select')
  baseSelect.className = 'lt-select'
  baseSelect.setAttribute('aria-label', uiText('baseRev'))
  baseLabel.append(baseLabelText, baseSelect)

  const targetLabel = document.createElement('label')
  targetLabel.className = 'lt-field-label'
  const targetLabelText = document.createTextNode(uiText('targetRev'))
  const targetSelect = document.createElement('select')
  targetSelect.className = 'lt-select'
  targetSelect.setAttribute('aria-label', uiText('targetRev'))
  targetLabel.append(targetLabelText, targetSelect)
  revGrid.append(baseLabel, targetLabel)

  const gitBtns = document.createElement('div')
  gitBtns.className = 'lt-row-gap'
  const sourceDiffBtn = document.createElement('button')
  sourceDiffBtn.type = 'button'
  sourceDiffBtn.className = 'lt-btn lt-btn-sm'
  sourceDiffBtn.textContent = uiText('showSourceDiff')
  sourceDiffBtn.addEventListener('click', () => {
    runGuarded('sourceDiff', sourceDiffBtn, () =>
      options.onLoadGitDiff(baseSelect.value || 'HEAD~1', targetSelect.value || 'WORKTREE')
    )
  })

  const visualDiffBtn = document.createElement('button')
  visualDiffBtn.type = 'button'
  visualDiffBtn.className = 'lt-btn lt-btn-sm lt-primary-btn'
  const visualDiffText = document.createTextNode(uiText('generateVisualDiffBtn'))
  visualDiffBtn.append(createIcon('diff'), visualDiffText)
  visualDiffBtn.addEventListener('click', () => {
    runGuarded('visualDiff', visualDiffBtn, () =>
      options.onGenerateVisualDiffPdf(baseSelect.value || 'HEAD~1', targetSelect.value || 'WORKTREE')
    )
  })
  gitBtns.append(sourceDiffBtn, visualDiffBtn)

  const visualDiffBanner = document.createElement('div')
  visualDiffBanner.className = 'lt-inline-status'
  visualDiffBanner.hidden = true

  gitControls.append(gitHeaderRow, revGrid, gitBtns, visualDiffBanner)

  const gitDiffContainer = document.createElement('div')
  gitDiffContainer.className = 'lt-git-diff-list'

  diffPane.append(gitControls, gitDiffContainer)

  // ================================================================== Tab 2: GitHub PR Sync & Publish
  const githubPane = document.createElement('div')
  githubPane.className = 'lt-tab-pane'
  githubPane.setAttribute('role', 'tabpanel')
  githubPane.hidden = true

  const ghLinkedCard = document.createElement('div')
  ghLinkedCard.className = 'lt-ol-card lt-gh-card'
  const ghHead = document.createElement('div')
  ghHead.className = 'lt-row-between'
  const ghTitle = document.createElement('strong')
  ghTitle.textContent = uiText('ghCardTitle')
  const ghListBtn = document.createElement('button')
  ghListBtn.type = 'button'
  ghListBtn.className = 'lt-btn lt-btn-sm'
  const ghListText = document.createTextNode(uiText('ghListPrs'))
  ghListBtn.append(createIcon('refresh'), ghListText)
  ghHead.append(ghTitle, ghListBtn)

  const ghStatusBox = document.createElement('div')
  ghStatusBox.className = 'lt-ol-status lt-muted'
  ghStatusBox.textContent = uiText('ghNoLinkedPr')

  const ghSyncLine = document.createElement('div')
  ghSyncLine.className = 'lt-gh-sync-line lt-row-between lt-muted'
  ghSyncLine.hidden = true
  const ghSyncLineText = document.createElement('span')
  const ghSyncTurnOffBtn = document.createElement('button')
  ghSyncTurnOffBtn.type = 'button'
  ghSyncTurnOffBtn.className = 'lt-btn lt-btn-sm'
  ghSyncTurnOffBtn.textContent = uiText('ghTurnOffSync')
  ghSyncTurnOffBtn.addEventListener('click', () => {
    runGuarded('ghSyncTurnOff', ghSyncTurnOffBtn, () => options.onSetGithubSync?.(false), setGhError)
  })
  ghSyncLine.append(ghSyncLineText, ghSyncTurnOffBtn)

  const ghActionRow = document.createElement('div')
  ghActionRow.className = 'lt-row-gap'
  const ghSyncBtn = document.createElement('button')
  ghSyncBtn.type = 'button'
  ghSyncBtn.className = 'lt-btn lt-btn-sm'
  ghSyncBtn.textContent = uiText('ghSyncNow')
  ghSyncBtn.addEventListener('click', () => runGuarded('ghSync', ghSyncBtn, () => options.onSyncGithubPr?.(), setGhError))

  const ghOpenPublishBtn = document.createElement('button')
  ghOpenPublishBtn.type = 'button'
  ghOpenPublishBtn.className = 'lt-btn lt-btn-sm lt-primary-btn'
  ghOpenPublishBtn.textContent = uiText('ghPublishToPr')

  const ghUnlinkBtn = document.createElement('button')
  ghUnlinkBtn.type = 'button'
  ghUnlinkBtn.className = 'lt-btn lt-btn-sm'
  ghUnlinkBtn.textContent = uiText('ghUnlink')
  ghUnlinkBtn.hidden = true
  ghUnlinkBtn.addEventListener('click', () => runGuarded('ghUnlink', ghUnlinkBtn, () => options.onLinkGithubPr?.(null), setGhError))

  const ghOpenUrlBtn = document.createElement('button')
  ghOpenUrlBtn.type = 'button'
  ghOpenUrlBtn.className = 'lt-btn lt-btn-sm'
  ghOpenUrlBtn.hidden = true
  const ghOpenUrlText = document.createTextNode(uiText('ghOpenOnGithub'))
  ghOpenUrlBtn.append(createIcon('external'), ghOpenUrlText)

  ghActionRow.append(ghSyncBtn, ghOpenPublishBtn, ghOpenUrlBtn, ghUnlinkBtn)

  const ghPrPickerList = document.createElement('div')
  ghPrPickerList.className = 'lt-gh-pr-list'

  const ghCreateBox = document.createElement('div')
  ghCreateBox.className = 'lt-gh-create-box'
  const ghCreateTitleLbl = document.createElement('label')
  ghCreateTitleLbl.className = 'lt-field-label'
  const ghCreateTitleText = document.createTextNode(uiText('ghCreateReviewPr'))
  const ghCreateTitleInput = document.createElement('input')
  ghCreateTitleInput.type = 'text'
  ghCreateTitleInput.className = 'lt-input'
  ghCreateTitleInput.placeholder = uiText('ghReviewPrTitlePlaceholder')
  ghCreateTitleInput.setAttribute('aria-label', uiText('ghCreateReviewPr'))
  ghCreateTitleLbl.append(ghCreateTitleText, ghCreateTitleInput)

  const ghCreateOptsRow = document.createElement('div')
  ghCreateOptsRow.className = 'lt-row-gap'
  const ghCreateModeSelect = document.createElement('select')
  ghCreateModeSelect.className = 'lt-select'
  ghCreateModeSelect.setAttribute('aria-label', uiText('ghReviewPrModeAria'))
  const optChanges = document.createElement('option')
  optChanges.value = 'changes'
  optChanges.textContent = uiText('ghChangesSinceBase')
  const optWhole = document.createElement('option')
  optWhole.value = 'whole-document'
  optWhole.textContent = uiText('ghCreateWholeDocPr')
  ghCreateModeSelect.append(optChanges, optWhole)

  const ghCreateBaseInput = document.createElement('input')
  ghCreateBaseInput.type = 'text'
  ghCreateBaseInput.className = 'lt-input'
  ghCreateBaseInput.placeholder = uiText('ghBaseBranchPlaceholder')
  ghCreateBaseInput.setAttribute('aria-label', uiText('ghBaseBranchPlaceholder'))

  const ghDraftLabel = document.createElement('label')
  ghDraftLabel.className = 'lt-checkbox-label'
  const ghDraftCheckbox = document.createElement('input')
  ghDraftCheckbox.type = 'checkbox'
  ghDraftCheckbox.checked = true
  const ghDraftText = document.createTextNode(uiText('ghDraftLabel'))
  ghDraftLabel.append(ghDraftCheckbox, ghDraftText)

  const ghCreateBtn = document.createElement('button')
  ghCreateBtn.type = 'button'
  ghCreateBtn.className = 'lt-btn lt-btn-sm'
  ghCreateBtn.textContent = uiText('ghCreatePrBtn')
  ghCreateBtn.addEventListener('click', () => {
    const titleVal = ghCreateTitleInput.value.trim() || 'Review from Lumen TeX'
    const baseVal = ghCreateBaseInput.value.trim() || undefined
    const mode = ghCreateModeSelect.value === 'whole-document' ? 'whole-document' : 'changes'
    runGuarded('ghCreate', ghCreateBtn, () =>
      options.onCreateGithubPr?.({
        title: titleVal,
        base: baseVal,
        draft: ghDraftCheckbox.checked,
        mode
      }),
      setGhError
    )
  })
  ghCreateOptsRow.append(ghCreateModeSelect, ghCreateBaseInput, ghDraftLabel, ghCreateBtn)
  ghCreateBox.append(ghCreateTitleLbl, ghCreateOptsRow)

  const ghMsgBox = document.createElement('div')
  ghMsgBox.className = 'lt-inline-status'
  ghMsgBox.hidden = true

  ghLinkedCard.append(ghHead, ghStatusBox, ghSyncLine, ghActionRow, ghPrPickerList, ghCreateBox, ghMsgBox)
  githubPane.append(ghLinkedCard)

  // ================================================================== Tab 3: Overleaf Git Integration
  const overleafPane = document.createElement('div')
  overleafPane.className = 'lt-tab-pane'
  overleafPane.setAttribute('role', 'tabpanel')
  overleafPane.hidden = true

  const olCard = document.createElement('div')
  olCard.className = 'lt-ol-card'
  const olHead = document.createElement('div')
  olHead.className = 'lt-row-between'
  const olTitle = document.createElement('strong')
  olTitle.textContent = uiText('overleafBridgeTitle')
  const olHeadBtns = document.createElement('div')
  olHeadBtns.className = 'lt-row-gap'
  let olSetupBtn: HTMLButtonElement | null = null
  if (options.onOpenCollabWizard) {
    olSetupBtn = document.createElement('button')
    olSetupBtn.type = 'button'
    olSetupBtn.className = 'lt-btn lt-btn-sm'
    olSetupBtn.textContent = uiText('collabSetup')
    olSetupBtn.addEventListener('click', () => options.onOpenCollabWizard?.())
    olHeadBtns.append(olSetupBtn)
  }
  let olIgnoreBtn: HTMLButtonElement | null = null
  if (options.onOpenIgnoreManager) {
    olIgnoreBtn = document.createElement('button')
    olIgnoreBtn.type = 'button'
    olIgnoreBtn.className = 'lt-btn lt-btn-sm'
    olIgnoreBtn.textContent = uiText('reviewIgnoreRulesEllipsis')
    olIgnoreBtn.addEventListener('click', () => void options.onOpenIgnoreManager?.({ initialScope: 'overleaf' }))
    olHeadBtns.append(olIgnoreBtn)
  }
  const olRefreshBtn = document.createElement('button')
  olRefreshBtn.type = 'button'
  olRefreshBtn.className = 'lt-btn lt-btn-sm'
  const olRefreshText = document.createTextNode(uiText('overleafCheckStatus'))
  olRefreshBtn.append(createIcon('refresh'), olRefreshText)
  olRefreshBtn.addEventListener('click', () => runGuarded('olRefresh', olRefreshBtn, () => options.onRefreshOverleafStatus(), setOlError))
  olHeadBtns.append(olRefreshBtn)
  olHead.append(olTitle, olHeadBtns)

  const olStatusBox = document.createElement('div')
  olStatusBox.className = 'lt-ol-status lt-muted'
  olStatusBox.textContent = uiText('overleafStatusHint')

  const olSyncRow = document.createElement('div')
  olSyncRow.className = 'lt-row-gap'
  const olFetchBtn = document.createElement('button')
  olFetchBtn.type = 'button'
  olFetchBtn.className = 'lt-btn lt-btn-sm'
  olFetchBtn.textContent = uiText('collabFetch')
  olFetchBtn.addEventListener('click', () => runGuarded('olFetch', olFetchBtn, () => options.onFetchOverleaf?.(), setOlError))

  const olPullBtn = document.createElement('button')
  olPullBtn.type = 'button'
  olPullBtn.className = 'lt-btn lt-btn-sm'
  olPullBtn.textContent = uiText('collabPull')
  olPullBtn.addEventListener('click', () => runGuarded('olPull', olPullBtn, () => options.onPullOverleaf?.('ff-only'), setOlError))

  const olMergeBtn = document.createElement('button')
  olMergeBtn.type = 'button'
  olMergeBtn.className = 'lt-btn lt-btn-sm'
  olMergeBtn.textContent = uiText('collabPullMerge')
  olMergeBtn.addEventListener('click', () => {
    if (options.onOpenMerge) runGuarded('olMerge', olMergeBtn, () => options.onOpenMerge?.(), setOlError)
    else runGuarded('olMerge', olMergeBtn, () => options.onPullOverleaf?.('merge'), setOlError)
  })

  const olPushBtn = document.createElement('button')
  olPushBtn.type = 'button'
  olPushBtn.className = 'lt-btn lt-btn-sm lt-primary-btn'
  olPushBtn.textContent = uiText('collabPush')
  olPushBtn.addEventListener('click', () => {
    runGuarded('olPush', olPushBtn, async () => {
      const preflight = await options.onRequestPushPreflight?.()
      if (preflight && dialogHost.hidden) openPushPreflightDialog(preflight)
    }, setOlError)
  })
  olSyncRow.append(olFetchBtn, olPullBtn, olMergeBtn, olPushBtn)

  const olMsgBox = document.createElement('div')
  olMsgBox.className = 'lt-inline-status'
  olMsgBox.hidden = true

  // Progressive disclosure for Git Token secret input
  const olTokenDetails = document.createElement('details')
  olTokenDetails.className = 'lt-ol-secret-group'
  const olTokenSummary = document.createElement('summary')
  olTokenSummary.className = 'lt-field-label'
  olTokenSummary.textContent = uiText('overleafTokenLabel')
  const olTokenRow = document.createElement('div')
  olTokenRow.className = 'lt-row-gap'
  const olTokenInput = document.createElement('input')
  olTokenInput.type = 'password'
  olTokenInput.className = 'lt-input'
  olTokenInput.placeholder = uiText('overleafTokenPlaceholder')
  olTokenInput.setAttribute('aria-label', uiText('overleafSetToken'))
  const olTokenSave = document.createElement('button')
  olTokenSave.type = 'button'
  olTokenSave.className = 'lt-btn lt-btn-sm'
  olTokenSave.textContent = uiText('overleafSaveBtn')
  olTokenSave.addEventListener('click', () => {
    const val = olTokenInput.value.trim()
    if (!val || !options.onSaveOverleafSecret) return
    runGuarded('olToken', olTokenSave, async () => {
      await options.onSaveOverleafSecret?.('overleaf_git_token', val)
      olTokenInput.value = ''
      await options.onRefreshOverleafStatus()
    }, setOlError)
  })
  const olTokenClear = document.createElement('button')
  olTokenClear.type = 'button'
  olTokenClear.className = 'lt-btn lt-btn-sm'
  olTokenClear.textContent = uiText('overleafSaveClear')
  olTokenClear.addEventListener('click', () => {
    if (!options.onClearOverleafSecret) return
    runGuarded('olToken', olTokenClear, async () => {
      await options.onClearOverleafSecret?.('overleaf_git_token')
      await options.onRefreshOverleafStatus()
    }, setOlError)
  })
  olTokenRow.append(olTokenInput, olTokenSave, olTokenClear)
  olTokenDetails.append(olTokenSummary, olTokenRow)

  const olBridgeNote = document.createElement('div')
  olBridgeNote.className = 'lt-ol-notice lt-muted'
  olBridgeNote.textContent = uiText('overleafBridgeNote')

  olCard.append(olHead, olStatusBox, olSyncRow, olMsgBox, olTokenDetails, olBridgeNote)
  overleafPane.append(olCard)

  // ---- Modal / Dialog overlay inside drawer (for GitHub Publish & Push Risk Preflight)
  const dialogHost = document.createElement('div')
  dialogHost.className = 'lt-drawer-dialog-host'
  dialogHost.hidden = true
  dialogHost.addEventListener('click', (e) => {
    if (e.target === dialogHost) closeDialog()
  })

  body.append(diffPane, githubPane, overleafPane)
  root.append(header, tabBar, body, dialogHost)

  // ---- Internal state
  let open = false
  let currentTab: 'diff' | 'github' | 'overleaf' = 'diff'
  let reviewState: ReviewState = { version: 1, threads: [], suggestions: [] }
  let currentCollabStatus: CollabStatus | null = null
  let currentPrs: GithubPrRef[] = []
  let ghSyncEnabled = true
  let ghPollSeconds = 60
  let lastGitLog: { isGitRepo: boolean; branch: string | null; head: string | null; commits: GitCommitInfo[] } | null = null
  let lastGitDiff: { isGitRepo: boolean; baseRev: string; targetRev: string; files: GitDiffFile[] } | null = null
  let lastVisualDiffStatus: { state: 'idle' | 'running' | 'ready' | 'failed'; message?: string } | null = null
  let lastOverleafStatus: OverleafStatusInfo | null | undefined = undefined
  let dialogFocusTrap: ReturnType<typeof mountDialogFocusTrap> | null = null
  const busyKeys = new Set<string>()

  function setGhError(msg: string) {
    ghMsgBox.hidden = false
    ghMsgBox.className = 'lt-inline-status is-failed'
    ghMsgBox.textContent = msg
  }

  function setOlError(msg: string) {
    olMsgBox.hidden = false
    olMsgBox.className = 'lt-inline-status is-failed'
    olMsgBox.textContent = msg
  }

  function runGuarded(
    key: string,
    btn: HTMLButtonElement,
    fn: () => Promise<unknown> | unknown,
    onError?: (msg: string) => void
  ): void {
    if (busyKeys.has(key) || btn.disabled) return
    busyKeys.add(key)
    btn.disabled = true
    btn.setAttribute('aria-busy', 'true')
    void Promise.resolve()
      .then(() => fn())
      .catch((err) => {
        const msg = err instanceof Error ? err.message : String(err)
        onError?.(msg)
      })
      .finally(() => {
        busyKeys.delete(key)
        btn.disabled = false
        btn.removeAttribute('aria-busy')
      })
  }

  function setOpen(next: boolean) {
    const changed = open !== next
    open = next
    root.hidden = !next
    if (changed) options.onOpenChanged?.(next)
  }

  function setTab(tab: ReviewTab) {
    const norm = normalizeTab(tab)
    currentTab = norm
    diffTabBtn.classList.toggle('is-active', norm === 'diff')
    githubTabBtn.classList.toggle('is-active', norm === 'github')
    overleafTabBtn.classList.toggle('is-active', norm === 'overleaf')
    diffTabBtn.setAttribute('aria-selected', String(norm === 'diff'))
    githubTabBtn.setAttribute('aria-selected', String(norm === 'github'))
    overleafTabBtn.setAttribute('aria-selected', String(norm === 'overleaf'))
    diffPane.hidden = norm !== 'diff'
    githubPane.hidden = norm !== 'github'
    overleafPane.hidden = norm !== 'overleaf'
  }
  setTab('diff')

  function closeDialog() {
    dialogFocusTrap?.destroy()
    dialogFocusTrap = null
    dialogHost.hidden = true
    dialogHost.replaceChildren()
  }

  function renderGithubCard() {
    const gh = currentCollabStatus?.github
    ghSyncLine.hidden = true
    if (!gh) {
      ghStatusBox.textContent =
        currentCollabStatus?.provider === 'github' || currentCollabStatus?.provider === 'ghe'
          ? uiText('ghCheckingPr')
          : uiText('ghNoRemote')
      ghUnlinkBtn.hidden = true
      ghOpenUrlBtn.hidden = true
      ghSyncBtn.disabled = true
      return
    }
    if (!gh.ghFound) {
      ghStatusBox.textContent = uiText('ghCliMissing')
      ghUnlinkBtn.hidden = true
      ghOpenUrlBtn.hidden = true
      ghSyncBtn.disabled = true
      return
    }
    if (!gh.authed) {
      ghStatusBox.textContent = uiText('ghCliNotAuthed')
      ghUnlinkBtn.hidden = true
      ghOpenUrlBtn.hidden = true
      ghSyncBtn.disabled = true
      return
    }
    if (gh.pr) {
      ghStatusBox.textContent = `Linked PR #${gh.pr.number}: ${gh.pr.title} (${gh.pr.state}${gh.pr.isDraft ? ', draft' : ''})`
      ghUnlinkBtn.hidden = false
      ghSyncBtn.disabled = false
      ghSyncLine.hidden = false
      ghSyncLineText.textContent = ghSyncEnabled
        ? uiText('ghSyncStatusLine', { number: gh.pr.number, seconds: ghPollSeconds })
        : uiText('ghSyncPausedLine')
      ghSyncTurnOffBtn.hidden = !ghSyncEnabled
      if (/^https?:\/\//i.test(gh.pr.url)) {
        ghOpenUrlBtn.hidden = false
        ghOpenUrlBtn.onclick = () => {
          if (options.onOpenExternalUrl) options.onOpenExternalUrl(gh.pr!.url)
          else void orca?.shell?.openExternal(gh.pr!.url).catch(() => undefined)
        }
      } else {
        ghOpenUrlBtn.hidden = true
      }
    } else {
      ghStatusBox.textContent = uiText('ghSignedInPrompt', { login: gh.login ?? 'GitHub user' })
      ghUnlinkBtn.hidden = true
      ghOpenUrlBtn.hidden = true
      ghSyncBtn.disabled = true
    }
  }

  function renderPrPicker() {
    ghPrPickerList.replaceChildren()
    if (currentPrs.length === 0) return
    const hdr = document.createElement('div')
    hdr.className = 'lt-collab-sec-title'
    hdr.textContent = uiText('ghOpenPrsHeading')
    ghPrPickerList.append(hdr)
    for (const pr of currentPrs) {
      const row = document.createElement('div')
      row.className = 'lt-gh-pr-row lt-row-between'
      const info = document.createElement('span')
      info.className = 'lt-gh-pr-label'
      info.textContent = `#${pr.number} · ${pr.title} (${pr.baseRefName})`
      const linkBtn = document.createElement('button')
      linkBtn.type = 'button'
      linkBtn.className = 'lt-btn lt-btn-sm'
      linkBtn.textContent = uiText('ghLinkPr')
      linkBtn.addEventListener('click', () => runGuarded(`ghLink:${pr.number}`, linkBtn, () => options.onLinkGithubPr?.(pr.number), setGhError))
      row.append(info, linkBtn)
      ghPrPickerList.append(row)
    }
  }

  ghListBtn.addEventListener('click', () => {
    if (!options.onListGithubPrs) return
    runGuarded('ghList', ghListBtn, async () => {
      const prs = await options.onListGithubPrs?.({ state: 'open' })
      currentPrs = prs ?? []
      renderPrPicker()
    }, setGhError)
  })

  function openGithubPublishDialog(items?: { threads?: ReviewThread[]; suggestions?: ReviewSuggestion[] }) {
    setOpen(true)
    setTab('github')
    dialogHost.replaceChildren()
    dialogHost.hidden = false

    const dialog = document.createElement('div')
    dialog.className = 'lt-drawer-dialog'
    dialog.setAttribute('role', 'dialog')
    dialog.setAttribute('aria-modal', 'true')
    dialog.setAttribute('aria-label', uiText('ghPublishToPr'))

    const dHead = document.createElement('div')
    dHead.className = 'lt-row-between lt-drawer-dialog-head'
    const dTitle = document.createElement('strong')
    dTitle.textContent = uiText('ghPublishToPr')
    const dClose = document.createElement('button')
    dClose.type = 'button'
    dClose.className = 'lt-icon-btn'
    dClose.setAttribute('aria-label', uiText('cancel'))
    dClose.append(createIcon('close'))
    dClose.addEventListener('click', closeDialog)
    dHead.append(dTitle, dClose)

    const dBody = document.createElement('div')
    dBody.className = 'lt-drawer-dialog-body'

    const threads = (items?.threads ?? reviewState.threads).filter((t) => t.source === 'local' && !t.external)
    const suggestions = (items?.suggestions ?? reviewState.suggestions).filter(
      (s) => (s.source === 'local' || s.source === 'track' || s.source === 'agent') && s.status === 'pending' && !s.external
    )

    const list = document.createElement('div')
    list.className = 'lt-gh-publish-list'
    const selectedIds = new Set<string>()

    const addItemRow = (id: string, kind: string, loc: string, preview: string) => {
      selectedIds.add(id)
      const row = document.createElement('label')
      row.className = 'lt-gh-publish-item'
      const cb = document.createElement('input')
      cb.type = 'checkbox'
      cb.checked = true
      cb.addEventListener('change', () => {
        if (cb.checked) selectedIds.add(id)
        else selectedIds.delete(id)
      })
      const badge = document.createElement('span')
      badge.className = 'lt-badge lt-badge-muted'
      badge.textContent = kind
      const textSpan = document.createElement('span')
      textSpan.textContent = `${loc} — ${preview.slice(0, 80)}`
      row.append(cb, badge, textSpan)
      list.append(row)
    }

    for (const t of threads) {
      addItemRow(t.id, 'Comment', `${t.anchor.file}:${t.anchor.line}`, t.messages[0]?.text ?? '')
    }
    for (const s of suggestions) {
      addItemRow(s.id, 'Suggestion', `${s.anchor.file}:${s.anchor.line}`, s.proposedText || '(delete)')
    }

    if (selectedIds.size === 0) {
      const empty = document.createElement('div')
      empty.className = 'lt-muted lt-empty-note'
      empty.textContent = uiText('ghNoUnpublishedItems')
      list.append(empty)
    }

    const modeRow = document.createElement('label')
    modeRow.className = 'lt-checkbox-label'
    const batchCheckbox = document.createElement('input')
    batchCheckbox.type = 'checkbox'
    batchCheckbox.checked = true
    modeRow.append(batchCheckbox, document.createTextNode(uiText('ghPublishAsReview')))

    const resultBox = document.createElement('div')
    resultBox.className = 'lt-gh-publish-results'
    resultBox.hidden = true

    const btnRow = document.createElement('div')
    btnRow.className = 'lt-row-gap'
    const cancelBtn = document.createElement('button')
    cancelBtn.type = 'button'
    cancelBtn.className = 'lt-btn lt-btn-sm'
    cancelBtn.textContent = uiText('cancel')
    cancelBtn.addEventListener('click', closeDialog)

    const publishBtn = document.createElement('button')
    publishBtn.type = 'button'
    publishBtn.className = 'lt-btn lt-btn-sm lt-primary-btn'
    publishBtn.textContent = uiText('ghPublishToPr')
    publishBtn.disabled = selectedIds.size === 0
    publishBtn.addEventListener('click', async () => {
      if (!options.onPublishGithub || selectedIds.size === 0) return
      publishBtn.disabled = true
      try {
        const res = await options.onPublishGithub({
          itemIds: [...selectedIds],
          mode: batchCheckbox.checked ? 'review' : 'individual'
        })
        resultBox.hidden = false
        resultBox.replaceChildren()
        if (res?.results) {
          for (const r of res.results) {
            const line = document.createElement('div')
            line.className = 'lt-gh-publish-result-row'
            line.textContent = `${r.itemId}: ${r.fidelity}${r.message ? ` — ${r.message}` : ''}`
            resultBox.append(line)
          }
        } else {
          resultBox.textContent = uiText('reviewPublished')
        }
      } catch (err) {
        resultBox.hidden = false
        resultBox.textContent = err instanceof Error ? err.message : 'Publish failed.'
      } finally {
        publishBtn.disabled = false
      }
    })

    btnRow.append(cancelBtn, publishBtn)
    const dFooter = document.createElement('div')
    dFooter.className = 'lt-drawer-dialog-footer'
    dFooter.append(resultBox, btnRow)
    dBody.append(list, modeRow)
    dialog.append(dHead, dBody, dFooter)
    dialogHost.append(dialog)
    dialogFocusTrap?.destroy()
    dialogFocusTrap = mountDialogFocusTrap(dialog, { onClose: closeDialog })
    requestAnimationFrame(() => dialogFocusTrap?.focusInitial())
  }

  ghOpenPublishBtn.addEventListener('click', () => openGithubPublishDialog())

  function openPushPreflightDialog(preflight: PushPreflight, initialErrorMessage?: string) {
    setOpen(true)
    dialogHost.replaceChildren()
    dialogHost.hidden = false

    const dialog = document.createElement('div')
    dialog.className = 'lt-drawer-dialog lt-push-preflight-dialog'
    dialog.setAttribute('role', 'dialog')
    dialog.setAttribute('aria-modal', 'true')
    dialog.setAttribute('aria-label', uiText('collabPushPreflightTitle'))

    const dHead = document.createElement('div')
    dHead.className = 'lt-row-between lt-drawer-dialog-head'
    const dTitle = document.createElement('strong')
    dTitle.textContent = `${uiText('collabPushPreflightTitle')} (${preflight.target.remote}/${preflight.target.branch})`
    const dHeadRight = document.createElement('div')
    dHeadRight.className = 'lt-row-gap'
    const riskBadge = document.createElement('span')
    riskBadge.className = `lt-badge lt-badge-${
      preflight.risk === 'high' ? 'warning' : preflight.risk === 'low' ? 'accent' : 'ok'
    }`
    riskBadge.textContent = `Risk: ${preflight.risk}`
    const dClose = document.createElement('button')
    dClose.type = 'button'
    dClose.className = 'lt-icon-btn'
    dClose.setAttribute('aria-label', uiText('cancel'))
    dClose.append(createIcon('close'))
    dClose.addEventListener('click', closeDialog)
    dHeadRight.append(riskBadge, dClose)
    dHead.append(dTitle, dHeadRight)
    dialog.append(dHead)

    const dBody = document.createElement('div')
    dBody.className = 'lt-drawer-dialog-body'
    dialog.append(dBody)

    const uncommitted = preflight.uncommitted ?? []
    const summary = document.createElement('div')
    summary.className = 'lt-muted'
    summary.textContent =
      `${preflight.commits} commit(s) to push · ${preflight.behind} behind` +
      (uncommitted.length > 0 ? ` · ${uncommitted.length} uncommitted file(s)` : '')
    dBody.append(summary)

    if (preflight.overleafExcluded && preflight.overleafExcluded.length > 0) {
      const exclRow = document.createElement('div')
      exclRow.className = 'lt-preflight-excluded lt-row-between'
      const exclTxt = document.createElement('span')
      exclTxt.className = 'lt-muted'
      exclTxt.textContent = `Excluded from Overleaf via .overleafignore (${preflight.overleafExcluded.length} file${preflight.overleafExcluded.length === 1 ? '' : 's'}, kept on GitHub)`
      exclRow.append(exclTxt)
      if (options.onOpenIgnoreManager) {
        const editExclBtn = document.createElement('button')
        editExclBtn.type = 'button'
        editExclBtn.className = 'lt-btn lt-btn-sm'
        editExclBtn.textContent = uiText('reviewEditEllipsis')
        editExclBtn.addEventListener('click', () => {
          closeDialog()
          void options.onOpenIgnoreManager?.({ initialScope: 'overleaf' })
        })
        exclRow.append(editExclBtn)
      }
      dBody.append(exclRow)
    }

    if (preflight.blocked) {
      const blockedBox = document.createElement('div')
      blockedBox.className = 'lt-inline-status is-failed lt-row-between'
      const blockedTxt = document.createElement('span')
      blockedTxt.textContent = preflight.blocked
      blockedBox.append(blockedTxt)
      if (preflight.behind > 0 && (options.onOpenMerge || options.onPullOverleaf)) {
        const pullMergeBtn = document.createElement('button')
        pullMergeBtn.type = 'button'
        pullMergeBtn.className = 'lt-btn lt-btn-sm lt-primary-btn'
        pullMergeBtn.textContent = uiText('collabPullMergeCta')
        pullMergeBtn.addEventListener('click', () => {
          closeDialog()
          if (options.onOpenMerge) void options.onOpenMerge()
          else void options.onPullOverleaf?.('merge')
        })
        blockedBox.append(pullMergeBtn)
      } else if (/401|403|unauthorized|authentication|token/i.test(preflight.blocked) && options.onOpenCollabWizard) {
        const setupBtn = document.createElement('button')
        setupBtn.type = 'button'
        setupBtn.className = 'lt-btn lt-btn-sm lt-primary-btn'
        setupBtn.textContent = uiText('collabOpenSetupCta')
        setupBtn.addEventListener('click', () => {
          closeDialog()
          options.onOpenCollabWizard?.()
        })
        blockedBox.append(setupBtn)
      }
      dBody.append(blockedBox)
    }

    // Uncommitted local files section with checkboxes + commit message
    const selectedPaths = new Set<string>()
    let msgInput: HTMLInputElement | null = null
    let userEditedMsg = false
    const isOverleafTarget = preflight.target.kind === 'overleaf'

    if (uncommitted.length > 0 && options.onCommitAndPush) {
      const uncBox = document.createElement('div')
      uncBox.className = 'lt-preflight-uncommitted'

      const uncHead = document.createElement('div')
      uncHead.className = 'lt-row-between'
      const uncTitle = document.createElement('strong')
      uncTitle.textContent = `Uncommitted changes (${uncommitted.length}) — select to include`
      uncHead.append(uncTitle)
      if (options.onOpenIgnoreManager) {
        const ignAllBtn = document.createElement('button')
        ignAllBtn.type = 'button'
        ignAllBtn.className = 'lt-btn lt-btn-sm'
        ignAllBtn.textContent = uiText('reviewIgnoreRulesEllipsis')
        ignAllBtn.addEventListener('click', () => {
          closeDialog()
          void options.onOpenIgnoreManager?.({ initialScope: isOverleafTarget ? 'overleaf' : 'gitignore' })
        })
        uncHead.append(ignAllBtn)
      }
      uncBox.append(uncHead)

      const uncNote = document.createElement('div')
      uncNote.className = 'lt-muted'
      uncNote.style.fontSize = '11.5px'
      uncNote.textContent = uiText('reviewUncommittedNote')
      uncBox.append(uncNote)

      const uncList = document.createElement('div')
      uncList.className = 'lt-preflight-unc-list'

      for (const entry of uncommitted) {
        const isReviewFile = entry.rel === '.lumen-review.json' || entry.rel.startsWith('.lumen-review/')
        const defaultChecked = !(isOverleafTarget && isReviewFile)
        if (defaultChecked) selectedPaths.add(entry.rel)

        const row = document.createElement('div')
        row.className = 'lt-preflight-unc-row'

        const lbl = document.createElement('label')
        lbl.className = 'lt-preflight-unc-label'
        const cb = document.createElement('input')
        cb.type = 'checkbox'
        cb.checked = defaultChecked
        cb.addEventListener('change', () => {
          if (cb.checked) selectedPaths.add(entry.rel)
          else selectedPaths.delete(entry.rel)
          if (msgInput && !userEditedMsg) {
            msgInput.value = buildDefaultCommitMessage([...selectedPaths])
          }
          syncPushBtnState()
        })
        const stTag = document.createElement('span')
        stTag.className = 'lt-badge lt-badge-warning'
        stTag.textContent =
          entry.status === 'modified'
            ? 'M'
            : entry.status === 'untracked'
              ? 'U'
              : entry.status === 'deleted'
                ? 'D'
                : entry.status === 'added'
                  ? 'A'
                  : 'R'
        const pSpan = document.createElement('span')
        pSpan.className = 'lt-preflight-unc-path'
        pSpan.textContent = entry.rel
        lbl.append(cb, stTag, pSpan)
        row.append(lbl)

        if (options.onOpenIgnoreManager) {
          const ignBtn = document.createElement('button')
          ignBtn.type = 'button'
          ignBtn.className = 'lt-btn lt-btn-sm'
          ignBtn.textContent = uiText('reviewIgnoreBtn')
          ignBtn.title = `Add ${entry.rel} to ignore rules`
          ignBtn.addEventListener('click', () => {
            closeDialog()
            void options.onOpenIgnoreManager?.({
              initialScope: isReviewFile && isOverleafTarget ? 'overleaf' : 'gitignore',
              addPattern: entry.rel
            })
          })
          row.append(ignBtn)
        }
        uncList.append(row)
      }
      uncBox.append(uncList)

      msgInput = document.createElement('input')
      msgInput.type = 'text'
      msgInput.className = 'lt-input'
      msgInput.placeholder = uiText('reviewCommitMsgPlaceholder')
      msgInput.setAttribute('aria-label', uiText('reviewCommitMsgPlaceholder'))
      msgInput.value = buildDefaultCommitMessage([...selectedPaths])
      msgInput.addEventListener('input', () => {
        userEditedMsg = true
        syncPushBtnState()
      })
      msgInput.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && commitAndPushBtn && !commitAndPushBtn.disabled) {
          e.preventDefault()
          commitAndPushBtn.click()
        }
      })
      uncBox.append(msgInput)
      dBody.append(uncBox)
    }

    const actionStatus = document.createElement('div')
    actionStatus.className = 'lt-inline-status'
    if (initialErrorMessage) {
      actionStatus.hidden = false
      actionStatus.className = 'lt-inline-status is-failed'
      actionStatus.textContent = initialErrorMessage
    } else {
      actionStatus.hidden = true
    }

    if (preflight.reasons.length > 0) {
      const reasonList = document.createElement('ul')
      reasonList.className = 'lt-preflight-reasons'
      for (const reason of preflight.reasons) {
        const li = document.createElement('li')
        li.textContent = reason
        reasonList.append(li)
      }
      dBody.append(reasonList)
    }

    if (preflight.files.length > 0) {
      const fileList = document.createElement('div')
      fileList.className = 'lt-preflight-files'
      for (const f of preflight.files) {
        const row = document.createElement('div')
        row.className = 'lt-preflight-file-row'
        row.textContent = `${f.rel}: +${f.added} / -${f.deleted}${f.eolChurn ? ' (EOL churn)' : ''}`
        fileList.append(row)
      }
      dBody.append(fileList)
    }

    if (preflight.affectedExternalThreads.length > 0) {
      const affBox = document.createElement('div')
      affBox.className = 'lt-preflight-affected'
      affBox.textContent = `Affected external threads: ${preflight.affectedExternalThreads
        .map((t) => `${t.file}:${t.line}`)
        .join(', ')}`
      dBody.append(affBox)
    }

    let ackCheckbox: HTMLInputElement | null = null
    if (preflight.risk === 'high') {
      const ackLabel = document.createElement('label')
      ackLabel.className = 'lt-checkbox-label lt-push-ack-label'
      const cb = document.createElement('input')
      cb.type = 'checkbox'
      cb.className = 'lt-push-ack-checkbox'
      ackCheckbox = cb
      ackLabel.append(cb, document.createTextNode(uiText('collabAcknowledgeRisk')))
      dBody.append(ackLabel)
    }

    const actions = document.createElement('div')
    actions.className = 'lt-row-gap'

    if (options.onExportMarkupBeforePush) {
      const exportBtn = document.createElement('button')
      exportBtn.type = 'button'
      exportBtn.className = 'lt-btn lt-btn-sm'
      exportBtn.textContent = uiText('collabExportBeforePush')
      exportBtn.addEventListener('click', () => {
        closeDialog()
        void options.onExportMarkupBeforePush?.()
      })
      actions.append(exportBtn)
    }

    const cancelBtn = document.createElement('button')
    cancelBtn.type = 'button'
    cancelBtn.className = 'lt-btn lt-btn-sm'
    cancelBtn.textContent = uiText('cancel')
    cancelBtn.addEventListener('click', closeDialog)

    let commitOnlyBtn: HTMLButtonElement | null = null
    let commitAndPushBtn: HTMLButtonElement | null = null
    let actionBusy = false

    const pushAnywayBtn = document.createElement('button')
    pushAnywayBtn.type = 'button'
    pushAnywayBtn.className = 'lt-btn lt-btn-sm lt-primary-btn'
    pushAnywayBtn.textContent = uiText('collabPushAnyway')

    if (uncommitted.length > 0 && options.onCommitAndPush) {
      commitOnlyBtn = document.createElement('button')
      commitOnlyBtn.type = 'button'
      commitOnlyBtn.className = 'lt-btn lt-btn-sm'
      commitOnlyBtn.textContent = uiText('reviewCommitOnlyBtn')

      commitAndPushBtn = document.createElement('button')
      commitAndPushBtn.type = 'button'
      commitAndPushBtn.className = 'lt-btn lt-btn-sm lt-primary-btn'
      commitAndPushBtn.textContent = uiText('reviewCommitAndPushBtn')

      const runCommit = async (pushAfter: boolean) => {
        if (actionBusy || selectedPaths.size === 0) return
        const msg = (msgInput?.value ?? '').trim() || buildDefaultCommitMessage([...selectedPaths])
        actionBusy = true
        actionStatus.hidden = false
        actionStatus.className = 'lt-inline-status is-running'
        actionStatus.textContent = pushAfter ? 'Committing and pushing…' : 'Committing selected files…'
        syncPushBtnState()
        try {
          const res = await options.onCommitAndPush?.({
            paths: [...selectedPaths],
            message: msg,
            pushAfter,
            acknowledgeRisk: Boolean(ackCheckbox?.checked)
          })
          if (res?.needsReviewPreflight) {
            openPushPreflightDialog(res.needsReviewPreflight)
            return
          }
          if (res?.ok) {
            closeDialog()
            return
          }
          actionStatus.className = 'lt-inline-status is-failed'
          actionStatus.textContent = res?.message || 'Commit & Push did not complete.'
        } catch (err) {
          actionStatus.className = 'lt-inline-status is-failed'
          actionStatus.textContent = err instanceof Error ? err.message : 'Commit & Push failed.'
        } finally {
          actionBusy = false
          syncPushBtnState()
        }
      }

      commitOnlyBtn.addEventListener('click', () => void runCommit(false))
      commitAndPushBtn.addEventListener('click', () => void runCommit(true))
    }

    function syncPushBtnState() {
      const blocked = Boolean(preflight.blocked)
      const needsAck = preflight.risk === 'high' && !ackCheckbox?.checked
      const hasSelectedUncommitted = selectedPaths.size > 0
      const hasMsg = Boolean((msgInput?.value ?? '').trim())

      if (commitAndPushBtn && commitOnlyBtn) {
        commitOnlyBtn.disabled = actionBusy || !hasSelectedUncommitted || !hasMsg
        commitAndPushBtn.disabled = actionBusy || blocked || needsAck || !hasSelectedUncommitted || !hasMsg
        commitOnlyBtn.hidden = !hasSelectedUncommitted
        commitAndPushBtn.hidden = !hasSelectedUncommitted
        pushAnywayBtn.className = hasSelectedUncommitted ? 'lt-btn lt-btn-sm' : 'lt-btn lt-btn-sm lt-primary-btn'
        pushAnywayBtn.textContent = hasSelectedUncommitted ? 'Push committed only' : uiText('collabPushAnyway')
        pushAnywayBtn.hidden = hasSelectedUncommitted && preflight.commits === 0
      }

      pushAnywayBtn.disabled = actionBusy || blocked || needsAck
    }
    syncPushBtnState()
    ackCheckbox?.addEventListener('change', syncPushBtnState)

    pushAnywayBtn.addEventListener('click', async () => {
      if (pushAnywayBtn.disabled || actionBusy) return
      const ack = Boolean(ackCheckbox?.checked)
      actionBusy = true
      actionStatus.hidden = false
      actionStatus.className = 'lt-inline-status is-running'
      actionStatus.textContent = 'Pushing…'
      syncPushBtnState()
      try {
        const res = await options.onExecutePush?.(preflight.preflightId, ack)
        if (res && typeof res === 'object' && res.ok === false) {
          if (res.refreshedPreflight) {
            openPushPreflightDialog(
              res.refreshedPreflight,
              res.message || 'Push preflight refreshed — review and push again.'
            )
            return
          }
          actionStatus.hidden = false
          actionStatus.className = 'lt-inline-status is-failed lt-row-between'
          actionStatus.replaceChildren(document.createTextNode(res.message || 'Push failed.'))
          if (res.behind && res.behind > 0 && (options.onOpenMerge || options.onPullOverleaf)) {
            const pullMergeBtn = document.createElement('button')
            pullMergeBtn.type = 'button'
            pullMergeBtn.className = 'lt-btn lt-btn-sm lt-primary-btn'
            pullMergeBtn.textContent = uiText('collabPullMergeCta')
            pullMergeBtn.addEventListener('click', () => {
              closeDialog()
              if (options.onOpenMerge) void options.onOpenMerge()
              else void options.onPullOverleaf?.('merge')
            })
            actionStatus.append(pullMergeBtn)
          } else if (res.authError && options.onOpenCollabWizard) {
            const setupBtn = document.createElement('button')
            setupBtn.type = 'button'
            setupBtn.className = 'lt-btn lt-btn-sm lt-primary-btn'
            setupBtn.textContent = uiText('collabOpenSetupCta')
            setupBtn.addEventListener('click', () => {
              closeDialog()
              options.onOpenCollabWizard?.()
            })
            actionStatus.append(setupBtn)
          }
          return
        }
        closeDialog()
      } catch (err) {
        actionStatus.hidden = false
        actionStatus.className = 'lt-inline-status is-failed'
        actionStatus.textContent = err instanceof Error ? err.message : 'Push failed.'
      } finally {
        actionBusy = false
        syncPushBtnState()
      }
    })

    actions.append(cancelBtn)
    if (commitOnlyBtn) actions.append(commitOnlyBtn)
    actions.append(pushAnywayBtn)
    if (commitAndPushBtn) actions.append(commitAndPushBtn)
    const dFooter = document.createElement('div')
    dFooter.className = 'lt-drawer-dialog-footer'
    dFooter.append(actionStatus, actions)
    dialog.append(dFooter)
    dialogHost.append(dialog)
    dialogFocusTrap?.destroy()
    dialogFocusTrap = mountDialogFocusTrap(dialog, { onClose: closeDialog })
    requestAnimationFrame(() => dialogFocusTrap?.focusInitial())
  }

  function populateRevOptions(commits: GitCommitInfo[]) {
    const prevBase = baseSelect.value
    const prevTarget = targetSelect.value
    baseSelect.replaceChildren()
    targetSelect.replaceChildren()

    const specialBase = [
      { value: 'HEAD~1', label: 'HEAD~1 (previous commit)' },
      { value: 'HEAD', label: 'HEAD (latest commit)' }
    ]
    const specialTarget = [
      { value: 'WORKTREE', label: 'WORKTREE (working files)' },
      { value: 'OVERLAY', label: 'OVERLAY (unsaved editor buffers)' },
      { value: 'HEAD', label: 'HEAD (latest commit)' }
    ]

    for (const s of specialBase) {
      const opt = document.createElement('option')
      opt.value = s.value
      opt.textContent = s.label
      baseSelect.append(opt)
    }
    for (const s of specialTarget) {
      const opt = document.createElement('option')
      opt.value = s.value
      opt.textContent = s.label
      targetSelect.append(opt)
    }

    for (const c of commits) {
      const label = `${c.shortHash} — ${c.subject.slice(0, 48)}`
      const opt1 = document.createElement('option')
      opt1.value = c.shortHash
      opt1.textContent = label
      baseSelect.append(opt1)

      const opt2 = document.createElement('option')
      opt2.value = c.shortHash
      opt2.textContent = label
      targetSelect.append(opt2)
    }

    if (prevBase && [...baseSelect.options].some((o) => o.value === prevBase)) baseSelect.value = prevBase
    if (prevTarget && [...targetSelect.options].some((o) => o.value === prevTarget)) targetSelect.value = prevTarget
  }
  populateRevOptions([])

  return {
    element: root,
    setOpen,
    isOpen: () => open,
    setTab,

    openCommentComposer() {
      // Deprecated no-op shim; inline composer now lives in Review Rail.
    },

    openSuggestionComposer() {
      // Deprecated no-op shim; inline composer now lives in Review Rail.
    },

    setReviewState(state) {
      reviewState = state
    },

    setCollabStatus(status) {
      currentCollabStatus = status
      renderGithubCard()
    },

    setGithubPrs(prs) {
      currentPrs = prs
      renderPrPicker()
    },

    openGithubPublishDialog,
    openPushPreflightDialog,

    setGitLog(data) {
      lastGitLog = data
      if (!data.isGitRepo) {
        gitRepoLabel.textContent = uiText('notGitRepo')
        sourceDiffBtn.disabled = true
        visualDiffBtn.disabled = true
        populateRevOptions([])
        gitDiffContainer.replaceChildren()
        const note = document.createElement('div')
        note.className = 'lt-muted lt-empty-note'
        note.textContent = uiText('reviewGitInitNote')
        gitDiffContainer.append(note)
        return
      }
      sourceDiffBtn.disabled = false
      visualDiffBtn.disabled = false
      gitRepoLabel.textContent = uiText('reviewBranchSummary', {
        branch: data.branch ?? uiText('reviewBranchDetached'),
        count: data.commits.length
      })
      populateRevOptions(data.commits)
    },

    setGitDiff(data) {
      lastGitDiff = data
      gitDiffContainer.replaceChildren()
      if (!data.isGitRepo) return
      if (data.files.length === 0) {
        const empty = document.createElement('div')
        empty.className = 'lt-muted lt-empty-note'
        empty.textContent = uiText('reviewNoDiffBetween', { base: data.baseRev, target: data.targetRev })
        gitDiffContainer.append(empty)
        return
      }
      for (const file of data.files) {
        const card = document.createElement('div')
        card.className = 'lt-diff-file'
        const fileHead = document.createElement('div')
        fileHead.className = 'lt-diff-file-head'
        const name = document.createElement('span')
        name.textContent = file.file
        const st = document.createElement('span')
        st.className = 'lt-badge lt-badge-muted'
        st.textContent = file.status
        fileHead.append(name, st)
        card.append(fileHead)

        for (const hunk of file.hunks) {
          const pre = document.createElement('div')
          pre.className = 'lt-diff-hunk'
          const hdr = document.createElement('div')
          hdr.className = 'lt-diff-hunk-hdr'
          hdr.textContent = hunk.header
          pre.append(hdr)
          for (const line of hunk.lines) {
            const row = document.createElement('div')
            row.className =
              line.startsWith('+')
                ? 'lt-diff-line is-add'
                : line.startsWith('-')
                  ? 'lt-diff-line is-del'
                  : 'lt-diff-line'
            row.textContent = line
            pre.append(row)
          }
          card.append(pre)
        }
        gitDiffContainer.append(card)
      }
    },

    setVisualDiffStatus({ state, message }) {
      lastVisualDiffStatus = { state, message }
      if (state === 'idle') {
        visualDiffBanner.hidden = true
        visualDiffBtn.disabled = false
        return
      }
      visualDiffBanner.hidden = false
      visualDiffBanner.className = `lt-inline-status is-${state}`
      visualDiffBtn.disabled = state === 'running'
      visualDiffBanner.textContent =
        message ??
        (state === 'running'
          ? uiText('reviewVisualDiffRunning')
          : state === 'ready'
            ? uiText('reviewVisualDiffReady')
            : uiText('reviewVisualDiffFailed'))
    },

    setOverleafStatus(status) {
      lastOverleafStatus = status
      if (!status) {
        olStatusBox.textContent = uiText('reviewOverleafChecking')
        return
      }
      const secretsDisabled = status.protection === 'unavailable'
      olTokenInput.disabled = secretsDisabled
      olTokenSave.disabled = secretsDisabled
      olTokenDetails.open = status.configured && !status.hasToken

      const lines: string[] = []
      if (status.configured) {
        lines.push(
          uiText('reviewOverleafProjectLine', { id: status.projectId ?? '?' }) +
            (status.remoteName ? ` (${status.remoteName})` : '')
        )
        if (status.hasToken && status.remoteName) {
          lines.push(uiText('reviewOverleafSyncLine', { ahead: status.ahead, behind: status.behind }))
        }
      } else {
        lines.push(uiText('overleafNotConfigured'))
      }
      if (status.message) lines.push(status.message)
      olStatusBox.textContent = lines.join(' · ')
    },

    setOverleafMessage(message, isError = false) {
      if (!message) {
        olMsgBox.hidden = true
        return
      }
      olMsgBox.hidden = false
      olMsgBox.className = `lt-inline-status ${isError ? 'is-failed' : 'is-ready'}`
      olMsgBox.textContent = message
    },

    setGithubSyncConfig({ enabled, pollSeconds }) {
      ghSyncEnabled = enabled
      ghPollSeconds = pollSeconds
      renderGithubCard()
    },

    refreshLocale() {
      const dTitle = uiText('diffAndSync')
      root.setAttribute('aria-label', dTitle)
      title.textContent = dTitle
      closeBtn.title = uiText('closeNamed', { name: dTitle })
      closeBtn.setAttribute('aria-label', uiText('closeNamed', { name: dTitle }))
      tabBar.setAttribute('aria-label', dTitle)
      diffTab.labelText.textContent = uiText('diffTabLabel')
      githubTab.labelText.textContent = uiText('githubTabLabel')
      overleafTab.labelText.textContent = uiText('overleafTabLabel')

      gitRefreshText.textContent = uiText('refreshLog')
      baseLabelText.textContent = uiText('baseRev')
      baseSelect.setAttribute('aria-label', uiText('baseRev'))
      targetLabelText.textContent = uiText('targetRev')
      targetSelect.setAttribute('aria-label', uiText('targetRev'))
      sourceDiffBtn.textContent = uiText('showSourceDiff')
      visualDiffText.textContent = uiText('generateVisualDiffBtn')

      ghTitle.textContent = uiText('ghCardTitle')
      ghListText.textContent = uiText('ghListPrs')
      ghSyncTurnOffBtn.textContent = uiText('ghTurnOffSync')
      ghSyncBtn.textContent = uiText('ghSyncNow')
      ghOpenPublishBtn.textContent = uiText('ghPublishToPr')
      ghUnlinkBtn.textContent = uiText('ghUnlink')
      ghOpenUrlText.textContent = uiText('ghOpenOnGithub')
      ghCreateTitleText.textContent = uiText('ghCreateReviewPr')
      ghCreateTitleInput.placeholder = uiText('ghReviewPrTitlePlaceholder')
      ghCreateTitleInput.setAttribute('aria-label', uiText('ghCreateReviewPr'))
      ghCreateModeSelect.setAttribute('aria-label', uiText('ghReviewPrModeAria'))
      optChanges.textContent = uiText('ghChangesSinceBase')
      optWhole.textContent = uiText('ghCreateWholeDocPr')
      ghCreateBaseInput.placeholder = uiText('ghBaseBranchPlaceholder')
      ghCreateBaseInput.setAttribute('aria-label', uiText('ghBaseBranchPlaceholder'))
      ghDraftText.textContent = uiText('ghDraftLabel')
      ghCreateBtn.textContent = uiText('ghCreatePrBtn')

      olTitle.textContent = uiText('overleafBridgeTitle')
      if (olSetupBtn) olSetupBtn.textContent = uiText('collabSetup')
      if (olIgnoreBtn) olIgnoreBtn.textContent = uiText('reviewIgnoreRulesEllipsis')
      olRefreshText.textContent = uiText('overleafCheckStatus')
      olFetchBtn.textContent = uiText('collabFetch')
      olPullBtn.textContent = uiText('collabPull')
      olMergeBtn.textContent = uiText('collabPullMerge')
      olPushBtn.textContent = uiText('collabPush')
      olTokenSummary.textContent = uiText('overleafTokenLabel')
      olTokenInput.placeholder = uiText('overleafTokenPlaceholder')
      olTokenInput.setAttribute('aria-label', uiText('overleafSetToken'))
      olTokenSave.textContent = uiText('overleafSaveBtn')
      olTokenClear.textContent = uiText('overleafSaveClear')
      olBridgeNote.textContent = uiText('overleafBridgeNote')

      renderGithubCard()
      renderPrPicker()
      if (lastGitLog) this.setGitLog(lastGitLog)
      else gitRepoLabel.textContent = uiText('gitRepoLabel')
      if (lastGitDiff) this.setGitDiff(lastGitDiff)
      if (lastVisualDiffStatus) this.setVisualDiffStatus(lastVisualDiffStatus)
      if (lastOverleafStatus !== undefined) this.setOverleafStatus(lastOverleafStatus)
      else olStatusBox.textContent = uiText('overleafStatusHint')
    },

    destroy() {
      dialogFocusTrap?.destroy()
      dialogFocusTrap = null
      root.remove()
    }
  }
}
