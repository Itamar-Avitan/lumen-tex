import type { EditorState } from '@codemirror/state'
import type { EditorView } from '@codemirror/view'
import { uiText } from '../i18n/index'
import { type IgnoreScope } from '../ignore-rules'
import {
  applySuggestionAccept,
  closeComposer,
  composerField,
  createAnchorFromRange,
  openComposer,
  setReviewState
} from '../editor/review'
import {
  reconcileTrackedInView,
  resolveTracked,
  serializeTracked,
  trackedField
} from '../editor/track-changes'
import {
  stripUndefinedDeep,
  type CollabStatus,
  type Issue,
  type Loc,
  type MergeConflictFile,
  type MergeStrategy,
  type PushPreflight,
  type ReviewOp,
  type ReviewState,
  type ReviewSuggestion,
  type ReviewThread
} from '../protocol'
import { createAskAgentModal, type AskAgentController } from '../ui/ask-agent'
import { createCollabBadge, type CollabBadgeController } from '../ui/collab-badge'
import { createCollabWizard, type CollabWizardController } from '../ui/collab-wizard'
import { createIgnoreModal, type IgnoreModalController } from '../ui/ignore-modal'
import { createMergeModal, type MergeModalController } from '../ui/merge-modal'
import { createReviewDrawer, type PushExecuteResult, type ReviewDrawerController, type ReviewTab } from '../ui/review-drawer'
import { createReviewRail, type ReviewRailController } from '../ui/review-rail'
import { saveAsOrDownload } from './template-export'

function normRel(p: string): string {
  return p.replace(/\\/g, '/').replace(/^\/+/, '')
}

function emptyReviewState(): ReviewState {
  return { version: 1, threads: [], suggestions: [] }
}

function formatReviewMarkdown(state: ReviewState, projectRoot: string): string {
  const lines: string[] = [`# Review Notes (${projectRoot || 'project'})`, '']
  if (state.threads.length > 0) {
    lines.push('## Threads', '')
    for (const t of state.threads) {
      lines.push(`- **[${t.status}]** \`${t.anchor.file}:${t.anchor.line}\` — ${t.anchor.anchorText || ''}`)
      for (const m of t.messages) {
        lines.push(`  - **${m.author}**: ${m.text}`)
      }
    }
    lines.push('')
  }
  if (state.suggestions.length > 0) {
    lines.push('## Suggestions', '')
    for (const s of state.suggestions) {
      lines.push(
        `- **[${s.status}]** \`${s.anchor.file}:${s.anchor.line}\` by **${s.author}**: \`${s.anchor.anchorText}\` → \`${s.proposedText}\``
      )
      if (s.rationale) lines.push(`  - Rationale: ${s.rationale}`)
    }
    lines.push('')
  }
  return lines.join('\n')
}

export function buildAskAgentFixPrompt(issue: Issue, targetRel: string, lineNo: number): string {
  return uiText('askAgentFixPrompt', {
    severity: issue.severity,
    location: `${targetRel}:${lineNo}`,
    message: issue.message
  })
}

export interface ReviewWiringDeps {
  drawerSlotEl: HTMLElement
  railSlotEl: HTMLElement
  getSessionId: () => string
  getLoc: () => Loc
  getProjectDir: () => string
  getPrimaryRel?: () => string
  getActiveRel: () => string
  getAuthorName: () => string
  getPrimaryView: () => EditorView
  getSecondaryView: () => EditorView | null
  getActiveView: () => EditorView
  getFileText: (rel: string) => string | null
  isTexFile: (rel: string) => boolean
  setSuggestingMode: (next: boolean) => void
  getVenueName: () => string | undefined
  jumpToProjectLocation: (fileOrRel: string | null | undefined, line: number, revealSource: boolean) => Promise<void>
  reloadOpenFilesAfterSync: () => Promise<void>
  compileNow: () => Promise<void>
  showVisualDiffPdfBytes: (bytes: Uint8Array, info: { baseRev: string; targetRev: string }) => Promise<void>
  showToast: (
    message: string,
    variant?: 'info' | 'success' | 'error',
    opts?: { actionLabel?: string; onAction?: () => void }
  ) => void
  onReviewCountChanged?: (count: number) => void
  onRailOpenChanged?: (open: boolean) => void
  onDrawerOpenChanged?: (open: boolean) => void
}

export interface ReviewWiringController {
  getCollabBadge(): CollabBadgeController
  getReviewRail(): ReviewRailController | null
  getReviewDrawer(): ReviewDrawerController | null
  getReviewState(): ReviewState
  getCollabStatus(): CollabStatus | null
  ensureReviewRail(): ReviewRailController
  attachEditorView(view: EditorView): void
  ensureReviewDrawer(): ReviewDrawerController
  openReviewRail(): void
  openReviewDrawer(tab?: ReviewTab): void
  openReviewComposer(mode: 'comment' | 'suggestion'): void
  syncReviewToEditor(): void
  syncTrackedInActiveView(): void
  scheduleTrackedSync(): void
  /** Removes the Review entry of a suggestion that was undone, and saves it again on redo. */
  followHistory(delta: { removed: readonly string[]; added: readonly string[] }, rel: string, state: EditorState): Promise<void>
  /** Saves the pending suggestions held in any file's buffer to Review. */
  persistTracked(files: ReadonlyArray<{ rel: string; state: EditorState }>): Promise<void>
  hydrateBuffer(rel: string, view: Pick<EditorView, 'state' | 'dispatch'>): void
  loadReviewState(opts?: { reconcile?: boolean }): Promise<void>
  applyReviewOps(ops: ReviewOp[]): Promise<void>
  resolveTrackIds(ids: readonly string[], action: 'accept' | 'reject'): Promise<void>
  stepReviewItem(direction: 1 | -1): boolean
  acceptNextTracked(): Promise<boolean>
  rejectNextTracked(): Promise<boolean>
  refreshCollabStatus(): Promise<void>
  applyCollabStatus(status: CollabStatus | null): void
  openCollabWizard(): Promise<void>
  openMergeModal(notice?: string): Promise<void>
  openIgnoreModal(opts?: { initialScope?: IgnoreScope; addPattern?: string }): Promise<void>
  openAskAgentForSelection(): void
  openAskAgentForIssue(issue: Issue): Promise<void>
  refreshGitLog(): Promise<void>
  loadGitDiff(baseRev: string, targetRev: string): Promise<void>
  generateVisualDiffPdf(baseRev: string, targetRev: string): Promise<void>
  refreshOverleafStatus(): Promise<void>
  pullCollabRemote(mode: 'ff-only' | 'merge'): Promise<void>
  requestPushPreflight(): Promise<PushPreflight | null>
  executeCollabPush(preflightId: string, acknowledgeRisk: boolean): Promise<PushExecuteResult>
  refreshLocale(): void
  destroy(): void
}

export function createReviewWiringController(deps: ReviewWiringDeps): ReviewWiringController {
  let reviewState: ReviewState = emptyReviewState()
  /** Ids that have been in the saved review state; only their marks may be reconciled away. */
  const savedIds = new Set<string>()
  let driftedIds = new Set<string>()
  let collabStatus: CollabStatus | null = null
  let reviewRail: ReviewRailController | null = null
  let reviewDrawer: ReviewDrawerController | null = null
  let collabWizard: CollabWizardController | null = null
  let mergeModal: MergeModalController | null = null
  let ignoreModal: IgnoreModalController | null = null
  let askAgentModal: AskAgentController | null = null
  let trackedSyncTimer: number | null = null
  let collabRetryTimer: number | null = null
  let destroyed = false
  let applyingTracked = false
  let steppingIdx = -1
  let activeId: string | null = null

  function currentAnchorFromSelection() {
    const view = deps.getActiveView()
    const state = view.state
    const sel = state.selection.main
    const comp = state.field(composerField, false)
    const from = comp?.from ?? sel.from
    const to = comp?.to ?? sel.to
    return createAnchorFromRange(state.doc.toString(), normRel(deps.getActiveRel()), from, Math.max(from, to))
  }

  function syncReviewToEditor(): void {
    const activeRel = normRel(deps.getActiveRel())
    const extState = {
      threads: reviewState.threads,
      suggestions: reviewState.suggestions,
      activeFile: activeRel,
      activeId
    }
    setReviewState(deps.getPrimaryView(), extState)
    const sec = deps.getSecondaryView()
    if (sec) setReviewState(sec, extState)
    reviewRail?.setActiveFile(activeRel)
    reviewRail?.setReviewState(reviewState, driftedIds)
    reviewDrawer?.setReviewState(reviewState, driftedIds)
    const openCount =
      reviewState.threads.filter((t) => t.status === 'open').length +
      reviewState.suggestions.filter((s) => s.status === 'pending').length
    deps.onReviewCountChanged?.(openCount)
  }

  function resolveViewForFile(file?: string | null): EditorView | null {
    const clean = file ? normRel(file) : ''
    const activeClean = normRel(deps.getActiveRel())
    const primaryClean = normRel(deps.getPrimaryRel?.() ?? '')
    if (!clean || clean === activeClean) return deps.getActiveView()
    if (primaryClean && clean === primaryClean) return deps.getPrimaryView()
    return null
  }

  function syncTrackedInActiveView(): void {
    const activeRel = normRel(deps.getActiveRel())
    // .bib files hold suggestions too, when the Assistant proposes them.
    if (!deps.isTexFile(activeRel) && !/\.bib$/i.test(activeRel)) return
    const view = deps.getActiveView()
    reconcileTrackedInView(view, activeRel, reviewState.suggestions, savedIds)
  }

  async function applyReviewOps(ops: ReviewOp[]): Promise<void> {
    if (ops.length === 0) return
    const res = await orca.plugin.request(
      'review.apply',
      stripUndefinedDeep({
        ...deps.getLoc(),
        ops
      })
    )
    if (res?.state) {
      reviewState = res.state
      for (const s of reviewState.suggestions) savedIds.add(s.id)
      syncReviewToEditor()
    }
  }

  async function loadReviewState(opts: { reconcile?: boolean } = {}): Promise<void> {
    try {
      const sid = deps.getSessionId()
      const projectDir = deps.getProjectDir()
      const state = await orca.plugin.request(
        'review.load',
        {
          ...(sid ? { sessionId: sid } : {}),
          ...(projectDir ? { projectDir } : {})
        },
        { timeoutMs: 45_000 }
      )
      if (state) {
        reviewState = state
        for (const s of reviewState.suggestions) savedIds.add(s.id)
        syncReviewToEditor()
        if (opts.reconcile) syncTrackedInActiveView()
      }
    } catch {
      // Ignore transient load errors
    }
  }

  async function persistActiveTrackedChanges(): Promise<void> {
    if (applyingTracked) return
    const activeRel = normRel(deps.getActiveRel())
    if (!deps.isTexFile(activeRel)) return
    const view = deps.getActiveView()
    const serialized = serializeTracked(view.state, activeRel)
    const existingIds = new Set(reviewState.suggestions.map((s) => s.id))
    const ops: ReviewOp[] = serialized
      .filter((s) => !existingIds.has(s.id))
      .map((suggestion) => ({ op: 'suggestion.create' as const, suggestion }))
    if (ops.length > 0) {
      applyingTracked = true
      try {
        await applyReviewOps(ops)
      } finally {
        applyingTracked = false
      }
    }
  }

  /** Entries removed by an undo, which a redo brings back. */
  const undone = new Set<string>()

  async function followHistory(delta: { removed: readonly string[]; added: readonly string[] }, rel: string, state: EditorState): Promise<void> {
    const pending = new Set(reviewState.suggestions.filter((s) => s.source === 'track' && s.status === 'pending').map((s) => s.id))
    const gone = delta.removed.filter((id) => pending.has(id))
    for (const id of gone) {
      undone.add(id)
      savedIds.delete(id)
    }
    const back = new Set(delta.added.filter((id) => undone.has(id)))
    const ops: ReviewOp[] = [
      ...gone.map((suggestionId) => ({ op: 'suggestion.delete' as const, suggestionId })),
      ...(back.size ? serializeTracked(state, normRel(rel)) : [])
        .filter((s) => back.has(s.id))
        .map((suggestion) => ({ op: 'suggestion.create' as const, suggestion }))
    ]
    for (const id of back) undone.delete(id)
    await applyReviewOps(ops)
  }

  /** A buffer loaded off screen gets the saved marks too, so an edit cannot run over a pending one. */
  function hydrateBuffer(rel: string, view: Pick<EditorView, 'state' | 'dispatch'>): void {
    reconcileTrackedInView(view as EditorView, normRel(rel), reviewState.suggestions, savedIds)
  }

  /** Saves the new marks of several files in one write; throws when nothing was saved. */
  async function persistTracked(files: ReadonlyArray<{ rel: string; state: EditorState }>): Promise<void> {
    const known = new Set(reviewState.suggestions.map((s) => s.id))
    const ops: ReviewOp[] = files
      .flatMap(({ rel, state }) => serializeTracked(state, normRel(rel)))
      .filter((s) => !known.has(s.id))
      .map((suggestion) => ({ op: 'suggestion.create' as const, suggestion }))
    applyingTracked = true
    try {
      await applyReviewOps(ops)
    } finally {
      applyingTracked = false
    }
  }

  function scheduleTrackedSync(): void {
    if (trackedSyncTimer !== null) window.clearTimeout(trackedSyncTimer)
    trackedSyncTimer = window.setTimeout(() => {
      trackedSyncTimer = null
      void persistActiveTrackedChanges()
    }, 350)
  }

  async function addCommentAtSelection(text: string): Promise<void> {
    const clean = text.trim()
    if (!clean) return
    const anchor = currentAnchorFromSelection()
    const now = Date.now()
    await applyReviewOps([
      {
        op: 'thread.create',
        thread: {
          id: `th_${now}_${Math.random().toString(36).slice(2, 7)}`,
          anchor,
          status: 'open',
          source: 'local',
          createdAt: now,
          updatedAt: now,
          messages: [
            {
              id: `msg_${now}`,
              author: deps.getAuthorName(),
              text: clean,
              createdAt: now
            }
          ]
        }
      }
    ])
    closeComposer(deps.getActiveView())
  }

  async function addSuggestionAtSelection(proposedText: string, rationale: string): Promise<void> {
    const anchor = currentAnchorFromSelection()
    const now = Date.now()
    await applyReviewOps([
      {
        op: 'suggestion.create',
        suggestion: {
          id: `sug_${now}_${Math.random().toString(36).slice(2, 7)}`,
          anchor,
          author: deps.getAuthorName(),
          proposedText,
          ...(rationale.trim() ? { rationale: rationale.trim() } : {}),
          source: 'local',
          status: 'pending',
          createdAt: now,
          updatedAt: now
        }
      }
    ])
    closeComposer(deps.getActiveView())
  }

  async function acceptSuggestion(suggestionId: string): Promise<void> {
    const sug = reviewState.suggestions.find((s) => s.id === suggestionId)
    let view = sug ? resolveViewForFile(sug.anchor.file) : deps.getActiveView()
    if (!view && sug) {
      await deps.jumpToProjectLocation(sug.anchor.file, sug.anchor.line, false)
      view = deps.getActiveView()
    }
    if (view && !resolveTracked(view, [suggestionId], 'accept')) {
      if (sug && normRel(sug.anchor.file) === normRel(deps.getActiveRel())) {
        applySuggestionAccept(view, sug)
      }
    }
    await applyReviewOps([
      { op: 'suggestion.setStatus', suggestionId, status: 'accepted', at: Date.now() }
    ])
  }

  async function rejectSuggestion(suggestionId: string): Promise<void> {
    const sug = reviewState.suggestions.find((s) => s.id === suggestionId)
    let view = sug ? resolveViewForFile(sug.anchor.file) : deps.getActiveView()
    if (!view && sug) {
      await deps.jumpToProjectLocation(sug.anchor.file, sug.anchor.line, false)
      view = deps.getActiveView()
    }
    if (view) resolveTracked(view, [suggestionId], 'reject')
    await applyReviewOps([
      { op: 'suggestion.setStatus', suggestionId, status: 'rejected', at: Date.now() }
    ])
  }

  async function resolveTrackIds(ids: readonly string[], action: 'accept' | 'reject'): Promise<void> {
    if (ids.length === 0) return
    const primary = deps.getPrimaryView()
    resolveTracked(primary, ids, action)
    const sec = deps.getSecondaryView()
    if (sec && sec !== primary) resolveTracked(sec, ids, action)
    const status = action === 'accept' ? 'accepted' : 'rejected'
    const now = Date.now()
    const ops: ReviewOp[] = ids
      .filter((id) => reviewState.suggestions.some((s) => s.id === id))
      .map((suggestionId) => ({ op: 'suggestion.setStatus' as const, suggestionId, status, at: now }))
    if (ops.length > 0) await applyReviewOps(ops)
  }

  async function focusReviewItemAcrossFiles(item: ReviewThread | ReviewSuggestion): Promise<void> {
    activeId = item.id
    await deps.jumpToProjectLocation(normRel(item.anchor.file), item.anchor.line, true)
    reviewRail?.setActiveId(item.id)
  }

  async function exportReviewNotesMarkdown(): Promise<void> {
    const md = formatReviewMarkdown(reviewState, deps.getProjectDir())
    await saveAsOrDownload('review-notes.md', 'text/markdown', md, (m) => deps.showToast(m, 'error'))
  }

  async function importLatexMarkupFromActiveBuffer(): Promise<void> {
    try {
      const res = await orca.plugin.request('review.importMarkup', {
        sessionId: deps.getSessionId(),
        file: normRel(deps.getActiveRel())
      })
      if (res) {
        await loadReviewState({ reconcile: true })
        deps.showToast(uiText('railImportMarkup'), 'success')
      }
    } catch (err) {
      deps.showToast(err instanceof Error ? err.message : String(err), 'error')
    }
  }

  async function exportChangesMarkupAll(): Promise<void> {
    const ids = reviewState.suggestions.filter((s) => s.status === 'pending').map((s) => s.id)
    const res = await orca.plugin.request('review.exportMarkup', {
      sessionId: deps.getSessionId(),
      ids,
      style: 'changes',
      ensurePackage: true
    })
    if (res?.files?.length) {
      const bundleText = res.files.map((f) => `% === ${f.rel} ===\n${f.text}`).join('\n\n')
      await saveAsOrDownload('changes-markup.tex', 'text/plain', bundleText, (m) => deps.showToast(m, 'error'))
    }
  }

  function stepReviewItem(direction: 1 | -1): boolean {
    const items: Array<ReviewThread | ReviewSuggestion> = [
      ...reviewState.threads.filter((t) => t.status === 'open'),
      ...reviewState.suggestions.filter((s) => s.status === 'pending')
    ].sort((a, b) => a.anchor.file.localeCompare(b.anchor.file) || a.anchor.line - b.anchor.line)
    if (items.length === 0) return false
    steppingIdx = (steppingIdx + direction + items.length) % items.length
    void focusReviewItemAcrossFiles(items[steppingIdx])
    return true
  }

  async function acceptNextTracked(): Promise<boolean> {
    const tr = deps.getActiveView().state.field(trackedField, false)
    const first = tr?.list?.[0]
    if (first) {
      await acceptSuggestion(first.id)
      return true
    }
    const openSug = reviewState.suggestions.find((s) => s.status === 'pending')
    if (openSug) {
      await acceptSuggestion(openSug.id)
      return true
    }
    return false
  }

  async function rejectNextTracked(): Promise<boolean> {
    const tr = deps.getActiveView().state.field(trackedField, false)
    const first = tr?.list?.[0]
    if (first) {
      await rejectSuggestion(first.id)
      return true
    }
    const openSug = reviewState.suggestions.find((s) => s.status === 'pending')
    if (openSug) {
      await rejectSuggestion(openSug.id)
      return true
    }
    return false
  }

  function applyCollabStatus(status: CollabStatus | null): void {
    collabStatus = status
    collabBadge.setStatus(status)
    reviewDrawer?.setCollabStatus(status)
    if (status && collabWizard?.isOpen()) collabWizard.update(status)
  }

  async function refreshCollabStatus(attempt = 0): Promise<void> {
    try {
      const status = await orca.plugin.request(
        'collab.detect',
        stripUndefinedDeep({ ...deps.getLoc(), refresh: true }),
        { timeoutMs: 45_000 }
      )
      if (collabRetryTimer !== null) {
        window.clearTimeout(collabRetryTimer)
        collabRetryTimer = null
      }
      applyCollabStatus(status)
    } catch (err) {
      console.warn('Lumen TeX: collab.detect failed', err)
      if (attempt === 0 && !destroyed && collabStatus === null) {
        if (collabRetryTimer !== null) window.clearTimeout(collabRetryTimer)
        collabRetryTimer = window.setTimeout(() => {
          collabRetryTimer = null
          if (!destroyed && collabStatus === null) void refreshCollabStatus(1)
        }, 2000)
      }
    }
  }

  function isOverleafAuthError(msg: string): boolean {
    return /401|403|unauthorized|authentication|token|askpass|credential/i.test(msg)
  }

  function showCollabError(msg: string): void {
    if (isOverleafAuthError(msg) || (collabStatus?.effective === 'overleaf' && collabStatus.readiness === 'needs-setup')) {
      deps.showToast(msg, 'error', {
        actionLabel: uiText('collabOpenSetupCta'),
        onAction: () => void openCollabWizard()
      })
    } else {
      deps.showToast(msg, 'error')
    }
  }

  async function pullCollabRemote(mode: 'ff-only' | 'merge'): Promise<void> {
    try {
      const res = await orca.plugin.request('collab.pull', { ...deps.getLoc(), mode })
      applyCollabStatus(res.status)
      if (res.ok) {
        await deps.reloadOpenFilesAfterSync()
        deps.showToast(uiText('collabPull'), 'success')
      } else if (
        res.diverged ||
        (res.dirtyOverlap && res.dirtyOverlap.length > 0) ||
        (res.conflicts && res.conflicts.length > 0)
      ) {
        await openMergeModal(res.message)
      } else {
        const msg = res.message || 'Pull failed'
        showCollabError(msg)
        if (reviewDrawer?.isOpen()) reviewDrawer.setOverleafMessage(msg, true)
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      showCollabError(msg)
      if (reviewDrawer?.isOpen()) reviewDrawer.setOverleafMessage(msg, true)
    }
  }

  async function requestPushPreflight(): Promise<PushPreflight | null> {
    try {
      const preflight = await orca.plugin.request('collab.pushPreflight', deps.getLoc())
      if (preflight) ensureReviewDrawer().openPushPreflightDialog(preflight)
      return preflight ?? null
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      showCollabError(msg)
      if (reviewDrawer?.isOpen()) reviewDrawer.setOverleafMessage(msg, true)
      return null
    }
  }

  async function executeCollabPush(preflightId: string, acknowledgeRisk: boolean): Promise<PushExecuteResult> {
    try {
      const res = await orca.plugin.request('collab.push', {
        ...deps.getLoc(),
        preflightId,
        acknowledgeRisk
      })
      applyCollabStatus(res.status)
      if (res.ok) {
        deps.showToast(uiText('collabPush'), 'success')
        return { ok: true }
      }
      const msg = res.message || 'Push failed'
      if (/expired|HEAD changed since preflight/i.test(msg)) {
        const refreshed = await orca.plugin.request('collab.pushPreflight', deps.getLoc()).catch(() => null)
        if (refreshed) {
          return { ok: false, message: msg, refreshedPreflight: refreshed }
        }
      }
      const behindCount = res.status?.sync?.behind ?? 0
      const isBehind = behindCount > 0 || /behind|non-fast-forward|fetch first|pull before/i.test(msg)
      const authError = isOverleafAuthError(msg)
      showCollabError(msg)
      return {
        ok: false,
        message: msg,
        ...(isBehind ? { behind: Math.max(1, behindCount) } : {}),
        ...(authError ? { authError: true } : {})
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      const authError = isOverleafAuthError(msg)
      showCollabError(msg)
      return {
        ok: false,
        message: msg,
        ...(authError ? { authError: true } : {})
      }
    }
  }

  async function refreshGitLog(): Promise<void> {
    try {
      const data = await orca.plugin.request('review.gitLog', deps.getLoc())
      ensureReviewDrawer().setGitLog(data)
    } catch (err) {
      deps.showToast(err instanceof Error ? err.message : String(err), 'error')
    }
  }

  async function loadGitDiff(baseRev: string, targetRev: string): Promise<void> {
    try {
      const data = await orca.plugin.request('review.gitDiff', {
        ...deps.getLoc(),
        baseRev,
        targetRev
      })
      ensureReviewDrawer().setGitDiff(data)
    } catch (err) {
      deps.showToast(err instanceof Error ? err.message : String(err), 'error')
    }
  }

  async function generateVisualDiffPdf(baseRev: string, targetRev: string): Promise<void> {
    const drawer = ensureReviewDrawer()
    drawer.setVisualDiffStatus({ state: 'running' })
    try {
      const start = await orca.plugin.request('review.startLatexDiffPdf', {
        sessionId: deps.getSessionId(),
        baseRev,
        targetRev
      })
      let pollRes = await orca.plugin.request('review.pollLatexDiffPdf', { jobId: start.jobId })
      while (pollRes.status === 'running') {
        pollRes = await orca.plugin.request('review.pollLatexDiffPdf', { jobId: start.jobId })
      }
      if (pollRes.status === 'failed' || !pollRes.chunks) {
        drawer.setVisualDiffStatus({ state: 'failed', message: pollRes.message || 'Visual diff failed' })
        return
      }
      const chunks: Uint8Array[] = []
      let total = 0
      for (let i = 0; i < pollRes.chunks; i += 1) {
        const chunk = await orca.plugin.request('review.diffChunk', { jobId: start.jobId, index: i })
        const bin = atob(chunk.data)
        const buf = new Uint8Array(bin.length)
        for (let j = 0; j < bin.length; j += 1) buf[j] = bin.charCodeAt(j)
        chunks.push(buf)
        total += buf.byteLength
      }
      const merged = new Uint8Array(total)
      let pos = 0
      for (const c of chunks) {
        merged.set(c, pos)
        pos += c.byteLength
      }
      drawer.setVisualDiffStatus({ state: 'ready' })
      await deps.showVisualDiffPdfBytes(merged, { baseRev, targetRev })
    } catch (err) {
      drawer.setVisualDiffStatus({ state: 'failed', message: err instanceof Error ? err.message : String(err) })
    }
  }

  async function refreshOverleafStatus(): Promise<void> {
    try {
      const st = await orca.plugin.request('review.overleafStatus', deps.getLoc())
      ensureReviewDrawer().setOverleafStatus(st)
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      showCollabError(msg)
      reviewDrawer?.setOverleafMessage(msg, true)
    }
  }

  function openExternalUrl(url: string): void {
    if (!/^https?:\/\//i.test(url)) return
    void orca.shell?.openExternal(url).catch(() => undefined)
  }

  function ensureReviewRail(): ReviewRailController {
    if (reviewRail) return reviewRail
    reviewRail = createReviewRail({
      onAddComment: addCommentAtSelection,
      onAddSuggestion: addSuggestionAtSelection,
      onReplyThread: async (threadId, text) => {
        await applyReviewOps([
          {
            op: 'thread.reply',
            threadId,
            message: { id: `rep_${Date.now()}`, author: deps.getAuthorName(), text, createdAt: Date.now() }
          }
        ])
      },
      onToggleResolveThread: async (threadId) => {
        const cur = reviewState.threads.find((t) => t.id === threadId)
        const next = cur?.status === 'resolved' ? 'open' : 'resolved'
        await applyReviewOps([{ op: 'thread.setStatus', threadId, status: next, at: Date.now() }])
      },
      onDeleteThread: async (threadId) => {
        await applyReviewOps([{ op: 'thread.delete', threadId }])
      },
      onAcceptSuggestion: acceptSuggestion,
      onRejectSuggestion: rejectSuggestion,
      onDeleteSuggestion: async (suggestionId) => {
        await applyReviewOps([{ op: 'suggestion.delete', suggestionId }])
      },
      onAcceptTrackGroup: (ids) => resolveTrackIds(ids, 'accept'),
      onRejectTrackGroup: (ids) => resolveTrackIds(ids, 'reject'),
      onAcceptAllInFile: async () => {
        const openIds = reviewState.suggestions
          .filter((s) => normRel(s.anchor.file) === normRel(deps.getActiveRel()) && s.status === 'pending')
          .map((s) => s.id)
        await resolveTrackIds(openIds, 'accept')
      },
      onRejectAllInFile: async () => {
        const openIds = reviewState.suggestions
          .filter((s) => normRel(s.anchor.file) === normRel(deps.getActiveRel()) && s.status === 'pending')
          .map((s) => s.id)
        await resolveTrackIds(openIds, 'reject')
      },
      onFocusItem: (item) => void focusReviewItemAcrossFiles(item),
      onEditInPlaceInstead: () => {
        deps.setSuggestingMode(false)
        closeComposer(deps.getActiveView())
      },
      onExportReviewNotes: () => void exportReviewNotesMarkdown(),
      onImportLatexMarkup: () => void importLatexMarkupFromActiveBuffer(),
      onExportChangesMarkup: () => void exportChangesMarkupAll(),
      onOpenExternalUrl: openExternalUrl,
      onClose: () => {
        reviewRail?.setOpen(false)
        deps.onRailOpenChanged?.(false)
      },
      getSelectionPreview: () => {
        const v = deps.getActiveView()
        const s = v.state.selection.main
        return v.state.doc.sliceString(s.from, s.to)
      }
    })
    deps.railSlotEl.replaceChildren(reviewRail.element)
    try {
      const pv = deps.getPrimaryView()
      if (pv) reviewRail.attachView(pv, deps.railSlotEl.parentElement)
    } catch {
      // Attached once editor finishes constructing
    }
    reviewRail.setActiveFile(normRel(deps.getActiveRel()))
    reviewRail.setReviewState(reviewState, driftedIds)
    return reviewRail
  }

  function attachEditorView(view: EditorView): void {
    ensureReviewRail().attachView(view, deps.railSlotEl.parentElement)
  }

  function ensureReviewDrawer(): ReviewDrawerController {
    if (reviewDrawer) return reviewDrawer
    reviewDrawer = createReviewDrawer({
      onAddComment: addCommentAtSelection,
      onAddSuggestion: addSuggestionAtSelection,
      onReplyThread: async (threadId, text) => {
        await applyReviewOps([
          {
            op: 'thread.reply',
            threadId,
            message: { id: `rep_${Date.now()}`, author: deps.getAuthorName(), text, createdAt: Date.now() }
          }
        ])
      },
      onToggleResolveThread: async (threadId) => {
        const cur = reviewState.threads.find((t) => t.id === threadId)
        const next = cur?.status === 'resolved' ? 'open' : 'resolved'
        await applyReviewOps([{ op: 'thread.setStatus', threadId, status: next, at: Date.now() }])
      },
      onDeleteThread: async (threadId) => {
        await applyReviewOps([{ op: 'thread.delete', threadId }])
      },
      onAcceptSuggestion: acceptSuggestion,
      onRejectSuggestion: rejectSuggestion,
      onDeleteSuggestion: async (suggestionId) => {
        await applyReviewOps([{ op: 'suggestion.delete', suggestionId }])
      },
      onFocusItem: (item) => void focusReviewItemAcrossFiles(item),
      onExportReviewNotes: () => void exportReviewNotesMarkdown(),
      onImportLatexMarkup: () => void importLatexMarkupFromActiveBuffer(),
      onRefreshGitLog: refreshGitLog,
      onLoadGitDiff: loadGitDiff,
      onGenerateVisualDiffPdf: generateVisualDiffPdf,
      onRefreshOverleafStatus: refreshOverleafStatus,
      onSaveOverleafSecret: async (key, value) => {
        await orca.secrets.set(key, value)
        await refreshOverleafStatus()
      },
      onClearOverleafSecret: async (key) => {
        await orca.secrets.delete(key)
        await refreshOverleafStatus()
      },
      onFetchOverleaf: async () => {
        try {
          const st = await orca.plugin.request('collab.fetch', deps.getLoc())
          applyCollabStatus(st)
          await refreshOverleafStatus()
          reviewDrawer?.setOverleafMessage(null)
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err)
          showCollabError(msg)
          reviewDrawer?.setOverleafMessage(msg, true)
        }
      },
      onPullOverleaf: pullCollabRemote,
      onOpenMerge: () => openMergeModal(),
      onOpenCollabWizard: () => void openCollabWizard(),
      onRequestPushPreflight: requestPushPreflight,
      onExecutePush: executeCollabPush,
      onCommitAndPush: async (params) => {
        try {
          const commitRes = await orca.plugin.request('collab.commitFiles', {
            ...deps.getLoc(),
            paths: params.paths,
            message: params.message
          })
          applyCollabStatus(commitRes.status)
          if (!commitRes.ok || !params.pushAfter) {
            if (commitRes.ok) await refreshGitLog()
            return { ok: commitRes.ok, message: commitRes.message }
          }
          const preflight = await orca.plugin.request('collab.pushPreflight', deps.getLoc())
          if (!params.acknowledgeRisk && preflight.risk !== 'none') {
            return { ok: false, needsReviewPreflight: preflight }
          }
          const pushRes = await orca.plugin.request('collab.push', {
            ...deps.getLoc(),
            preflightId: preflight.preflightId,
            acknowledgeRisk: params.acknowledgeRisk
          })
          applyCollabStatus(pushRes.status)
          if (pushRes.ok) await refreshGitLog()
          else if (pushRes.message) showCollabError(pushRes.message)
          return { ok: pushRes.ok, message: pushRes.message }
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err)
          showCollabError(msg)
          return { ok: false, message: msg }
        }
      },
      onOpenIgnoreManager: (opts) => openIgnoreModal(opts),
      onExportMarkupBeforePush: exportChangesMarkupAll,
      onListGithubPrs: async (opts) => {
        const res = await orca.plugin.request('gh.listPrs', stripUndefinedDeep({ ...deps.getLoc(), ...opts }))
        return res.prs ?? []
      },
      onLinkGithubPr: async (number) => {
        try {
          const st = await orca.plugin.request('gh.linkPr', stripUndefinedDeep({ ...deps.getLoc(), number }))
          applyCollabStatus(st)
        } catch (err) {
          deps.showToast(err instanceof Error ? err.message : String(err), 'error')
        }
      },
      onCreateGithubPr: async (opts) => {
        try {
          const res = await orca.plugin.request('gh.createPr', stripUndefinedDeep({ ...deps.getLoc(), ...opts }))
          if (!res.ok) deps.showToast(res.message || 'Failed to create PR', 'error')
          await refreshCollabStatus()
        } catch (err) {
          deps.showToast(err instanceof Error ? err.message : String(err), 'error')
        }
      },
      onSyncGithubPr: async () => {
        try {
          await orca.plugin.request('gh.sync', deps.getLoc())
          await loadReviewState({ reconcile: true })
          await refreshCollabStatus()
        } catch (err) {
          deps.showToast(err instanceof Error ? err.message : String(err), 'error')
        }
      },
      onPublishGithub: async (opts) =>
        orca.plugin.request('gh.publish', stripUndefinedDeep({ ...deps.getLoc(), ...opts })),
      onOpenExternalUrl: openExternalUrl,
      onOpenChanged: (open) => deps.onDrawerOpenChanged?.(open),
      onClose: () => {
        reviewDrawer?.setOpen(false)
      }
    })
    deps.drawerSlotEl.append(reviewDrawer.element)
    reviewDrawer.setReviewState(reviewState, driftedIds)
    reviewDrawer.setCollabStatus(collabStatus)
    return reviewDrawer
  }

  async function openCollabWizard(): Promise<void> {
    if (!collabWizard) {
      collabWizard = createCollabWizard({
        getLoc: deps.getLoc,
        onStatusUpdated: applyCollabStatus
      })
    }
    const status =
      collabStatus ??
      (await orca.plugin.request(
        'collab.detect',
        stripUndefinedDeep({ ...deps.getLoc(), refresh: true }),
        { timeoutMs: 45_000 }
      ))
    applyCollabStatus(status)
    collabWizard.open(status)
  }

  async function openMergeModal(notice?: string): Promise<void> {
    if (!mergeModal) {
      mergeModal = createMergeModal({
        onLoadPreview: () => orca.plugin.request('collab.mergePreview', deps.getLoc()),
        onRunMerge: async (mode: MergeStrategy, opts) => {
          const res = await orca.plugin.request(
            'collab.pull',
            stripUndefinedDeep({
              ...deps.getLoc(),
              mode,
              ...(opts?.discardDirtyOverlap !== undefined ? { discardDirtyOverlap: opts.discardDirtyOverlap } : {})
            })
          )
          applyCollabStatus(res.status)
          return res as {
            ok: boolean
            dirtyOverlap?: string[]
            conflicts?: string[]
            conflictFiles?: MergeConflictFile[]
            message?: string
            status: CollabStatus
          }
        },
        onResolveMerge: async (action, resolutions) => {
          const res = await orca.plugin.request('collab.resolveMerge', {
            ...deps.getLoc(),
            action,
            resolutions
          })
          applyCollabStatus(res.status)
          return res
        },
        onDone: async () => {
          await deps.reloadOpenFilesAfterSync()
          await deps.compileNow()
        }
      })
    }
    await mergeModal.open({ notice })
  }

  async function openIgnoreModal(opts?: { initialScope?: IgnoreScope; addPattern?: string }): Promise<void> {
    if (!ignoreModal) {
      ignoreModal = createIgnoreModal({
        onLoadState: () => orca.plugin.request('collab.ignoreGet', deps.getLoc()),
        onSaveScope: async (params) => {
          const res = await orca.plugin.request('collab.ignoreSave', stripUndefinedDeep({ ...deps.getLoc(), ...params }))
          applyCollabStatus(res.status)
          return res
        },
        onUntrackPaths: async (paths) => {
          const res = await orca.plugin.request('collab.ignoreUntrack', { ...deps.getLoc(), paths })
          applyCollabStatus(res.status)
          return res
        },
        onDone: () => refreshCollabStatus()
      })
    }
    await ignoreModal.open(opts)
  }

  function ensureAskAgentModal(): AskAgentController {
    if (askAgentModal) return askAgentModal
    askAgentModal = createAskAgentModal({
      loadTargets: () =>
        orca.plugin.request(
          'agent.targets',
          stripUndefinedDeep({
            sessionId: deps.getSessionId() || undefined,
            workspaceId: deps.getLoc().workspaceId || undefined,
            projectDir: deps.getProjectDir() || undefined
          }),
          { timeoutMs: 25_000 }
        ),
      onSubmit: async (payload) => {
        const res = await orca.plugin.request(
          'agent.ask',
          stripUndefinedDeep({
            sessionId: deps.getSessionId(),
            ...payload
          }),
          { timeoutMs: 35_000 }
        )
        deps.showToast(res.message || 'Sent request to agent', res.ok ? 'success' : 'error')
      }
    })
    return askAgentModal
  }

  function openAskAgentForSelection(): void {
    const view = deps.getActiveView()
    const sel = view.state.selection.main
    const startLine = view.state.doc.lineAt(sel.from).number
    const endLine = view.state.doc.lineAt(Math.max(sel.from, sel.to)).number
    const selectedText = view.state.doc.sliceString(sel.from, Math.max(sel.from, sel.to))
    void ensureAskAgentModal().open({
      file: normRel(deps.getActiveRel()),
      startLine,
      endLine,
      selectedText,
      venue: deps.getVenueName()
    })
  }

  async function openAskAgentForIssue(issue: Issue): Promise<void> {
    const targetRel = issue.file ? normRel(issue.file) : normRel(deps.getActiveRel())
    const lineNo = Math.max(1, issue.line ?? 1)
    const prompt = buildAskAgentFixPrompt(issue, targetRel, lineNo)
    const docText = deps.getFileText(targetRel) ?? deps.getActiveView().state.doc.toString()
    const docLines = docText.split('\n')
    const startLine = Math.max(1, lineNo - 3)
    const endLine = Math.min(docLines.length, lineNo + 3)
    const selectedText = docLines.slice(startLine - 1, endLine).join('\n')
    await ensureAskAgentModal().open({
      file: targetRel,
      startLine,
      endLine,
      selectedText,
      initialPrompt: prompt,
      venue: deps.getVenueName()
    })
  }

  const collabBadge = createCollabBadge({
    onSetOverride: async (override) => {
      try {
        const st = await orca.plugin.request('collab.setOverride', { ...deps.getLoc(), override })
        applyCollabStatus(st)
      } catch (err) {
        deps.showToast(err instanceof Error ? err.message : String(err), 'error')
      }
    },
    onSetSharing: async (sharing) => {
      try {
        const rev = await orca.plugin.request('review.setSharing', { ...deps.getLoc(), sharing })
        if (collabStatus) applyCollabStatus({ ...collabStatus, review: rev })
        else await refreshCollabStatus()
      } catch (err) {
        deps.showToast(err instanceof Error ? err.message : String(err), 'error')
      }
    },
    onFetch: async () => {
      try {
        const st = await orca.plugin.request('collab.fetch', deps.getLoc())
        applyCollabStatus(st)
      } catch (err) {
        showCollabError(err instanceof Error ? err.message : String(err))
      }
    },
    onPull: pullCollabRemote,
    onOpenMerge: () => openMergeModal(),
    onOpenIgnoreManager: (opts) => openIgnoreModal(opts),
    onRequestPush: async () => {
      await requestPushPreflight()
    },
    onCommitReview: async () => {
      try {
        const res = await orca.plugin.request('review.commit', deps.getLoc())
        if (!res.ok && res.message) deps.showToast(res.message, 'error')
        await refreshCollabStatus()
      } catch (err) {
        deps.showToast(err instanceof Error ? err.message : String(err), 'error')
      }
    },
    onMigrateReview: async (dryRun) => {
      try {
        const res = await orca.plugin.request('review.migrate', { ...deps.getLoc(), dryRun })
        deps.showToast(`Migrated ${res.threads} threads, ${res.suggestions} suggestions`, 'success')
        await loadReviewState({ reconcile: true })
      } catch (err) {
        deps.showToast(err instanceof Error ? err.message : String(err), 'error')
      }
    },
    onOpenWizard: () => void openCollabWizard(),
    onSyncGithub: async () => {
      try {
        await orca.plugin.request('gh.sync', deps.getLoc())
        await loadReviewState({ reconcile: true })
        await refreshCollabStatus()
      } catch (err) {
        deps.showToast(err instanceof Error ? err.message : String(err), 'error')
      }
    },
    onLoadOutbox: async () => {
      const res = await orca.plugin.request('gh.outbox', deps.getLoc())
      return res.entries ?? []
    },
    onOutboxAction: async (opId, action) => {
      try {
        const res = await orca.plugin.request('gh.outboxAction', { ...deps.getLoc(), opId, action })
        collabBadge.setOutboxEntries(res.entries ?? [])
      } catch (err) {
        deps.showToast(err instanceof Error ? err.message : String(err), 'error')
      }
    },
    onOpenExternal: openExternalUrl
  })

  return {
    getCollabBadge: () => collabBadge,
    getReviewRail: () => reviewRail,
    getReviewDrawer: () => reviewDrawer,
    getReviewState: () => reviewState,
    getCollabStatus: () => collabStatus,
    ensureReviewRail,
    attachEditorView,
    ensureReviewDrawer,
    openReviewRail() {
      ensureReviewRail().setOpen(true)
      deps.onRailOpenChanged?.(true)
    },
    openReviewDrawer(tab?: ReviewTab) {
      const drawer = ensureReviewDrawer()
      if (tab) drawer.setTab(tab)
      drawer.setOpen(true)
    },
    openReviewComposer(mode) {
      ensureReviewRail().setOpen(true)
      deps.onRailOpenChanged?.(true)
      openComposer(deps.getActiveView(), mode)
    },
    syncReviewToEditor,
    syncTrackedInActiveView,
    scheduleTrackedSync,
    followHistory,
    persistTracked,
    hydrateBuffer,
    loadReviewState,
    applyReviewOps,
    resolveTrackIds,
    stepReviewItem,
    acceptNextTracked,
    rejectNextTracked,
    refreshCollabStatus,
    applyCollabStatus,
    openCollabWizard,
    openMergeModal,
    openIgnoreModal,
    openAskAgentForSelection,
    openAskAgentForIssue,
    refreshGitLog,
    loadGitDiff,
    generateVisualDiffPdf,
    refreshOverleafStatus,
    pullCollabRemote,
    requestPushPreflight,
    executeCollabPush,
    refreshLocale() {
      collabBadge.refreshLocale?.()
      reviewRail?.refreshLocale?.()
      reviewDrawer?.refreshLocale?.()
      collabWizard?.refreshLocale?.()
      mergeModal?.refreshLocale?.()
      ignoreModal?.refreshLocale?.()
      askAgentModal?.refreshLocale?.()
    },
    destroy() {
      destroyed = true
      if (trackedSyncTimer !== null) {
        window.clearTimeout(trackedSyncTimer)
        trackedSyncTimer = null
      }
      if (collabRetryTimer !== null) {
        window.clearTimeout(collabRetryTimer)
        collabRetryTimer = null
      }
      collabBadge.destroy()
      reviewRail?.destroy()
      reviewDrawer?.destroy()
      collabWizard?.destroy()
      mergeModal?.destroy()
      ignoreModal?.destroy()
      askAgentModal?.destroy()
    }
  }
}
