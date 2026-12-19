// Sync & Merge + Interactive Per-Hunk Conflict Resolver dialog.
import { uiText } from '../i18n/index'
import type { CollabStatus, MergeConflictFile, MergePreview, MergeStrategy } from '../protocol'
import {
  assembleResolvedContent,
  countConflictHunks,
  parseGitConflicts,
  resolveHunkText,
  type ConflictHunkSegment,
  type ConflictSegment,
  type HunkChoice
} from './conflict-parser'
import { mountDialogFocusTrap } from './dialog-trap'
import { createIcon } from './icons'

export interface MergeModalOptions {
  onLoadPreview: () => Promise<MergePreview>
  onRunMerge: (mode: MergeStrategy, opts?: { discardDirtyOverlap?: boolean }) => Promise<{
    ok: boolean
    dirtyOverlap?: string[]
    conflicts?: string[]
    conflictFiles?: MergeConflictFile[]
    message?: string
    status: CollabStatus
  }>
  onResolveMerge: (
    action: 'complete' | 'abort',
    resolutions?: Array<{ rel: string; text?: string; pick?: 'ours' | 'theirs' }>
  ) => Promise<{ ok: boolean; conflicts?: string[]; message?: string; status: CollabStatus }>
  onDone?: () => Promise<void> | void
}

export interface MergeModalController {
  open(initial?: { preview?: MergePreview; notice?: string }): Promise<void>
  close(): void
  isOpen(): boolean
  refreshLocale?(): void
  destroy(): void
}

interface FileResolverState {
  file: MergeConflictFile
  eol: string
  segments: ConflictSegment[]
  hunkChoices: Map<number, HunkChoice>
  /** Used when a conflicted file is binary OR has no standard conflict markers (e.g. delete/modify). */
  wholeFilePick?: 'ours' | 'theirs'
  /** Used when user edits a markerless text conflict directly. */
  wholeFileCustom?: string
}

export function createMergeModal(options: MergeModalOptions): MergeModalController {
  const backdrop = document.createElement('div')
  backdrop.className = 'lt-wizard-backdrop'
  backdrop.hidden = true

  const dialog = document.createElement('div')
  dialog.className = 'lt-wizard-dialog lt-merge-dialog'
  dialog.setAttribute('role', 'dialog')
  dialog.setAttribute('aria-modal', 'true')
  dialog.setAttribute('aria-label', uiText('mergeModalTitle'))

  const header = document.createElement('div')
  header.className = 'lt-drawer-header'
  const titleEl = document.createElement('span')
  titleEl.className = 'lt-drawer-title'
  titleEl.textContent = uiText('mergeModalTitle')
  const spacer = document.createElement('span')
  spacer.className = 'lt-spacer'
  const closeBtn = document.createElement('button')
  closeBtn.type = 'button'
  closeBtn.className = 'lt-icon-btn'
  closeBtn.setAttribute('aria-label', uiText('closeNamed', { name: uiText('mergeModalTitle') }))
  closeBtn.title = uiText('closeLabel')
  closeBtn.append(createIcon('close'))
  closeBtn.addEventListener('click', () => close())
  header.append(titleEl, spacer, closeBtn)

  const statusLine = document.createElement('div')
  statusLine.className = 'lt-inline-status'
  statusLine.hidden = true

  const body = document.createElement('div')
  body.className = 'lt-wizard-body lt-merge-body'

  const footer = document.createElement('div')
  footer.className = 'lt-merge-footer'

  dialog.append(header, statusLine, body, footer)
  backdrop.append(dialog)

  let openState = false
  let busy = false
  let preview: MergePreview | null = null
  let fileStates: FileResolverState[] = []
  let activeFileRel: string | null = null
  let discardDirtyChecked = true
  const editingHunks = new Set<string>()
  let focusTrap: ReturnType<typeof mountDialogFocusTrap> | null = null

  function setStatus(text: string | null, tone: 'idle' | 'running' | 'ready' | 'failed' = 'idle'): void {
    if (!text) {
      statusLine.hidden = true
      statusLine.textContent = ''
      return
    }
    statusLine.hidden = false
    statusLine.className = `lt-inline-status is-${tone}`
    statusLine.textContent = text
  }

  function buildFileStates(conflictFiles: MergeConflictFile[]): FileResolverState[] {
    return conflictFiles.map((file) => {
      const eol = file.content.includes('\r\n') ? '\r\n' : '\n'
      const segments = file.binary ? [] : parseGitConflicts(file.content)
      return {
        file,
        eol,
        segments,
        hunkChoices: new Map<number, HunkChoice>()
      }
    })
  }

  function isFileResolved(st: FileResolverState): boolean {
    if (st.file.binary) return Boolean(st.wholeFilePick)
    const hunkCount = countConflictHunks(st.segments)
    if (hunkCount === 0) {
      return Boolean(st.wholeFilePick || typeof st.wholeFileCustom === 'string')
    }
    return st.hunkChoices.size >= hunkCount
  }

  function countFileRemaining(st: FileResolverState): number {
    if (st.file.binary) return st.wholeFilePick ? 0 : 1
    const hunkCount = countConflictHunks(st.segments)
    if (hunkCount === 0) return st.wholeFilePick || typeof st.wholeFileCustom === 'string' ? 0 : 1
    return Math.max(0, hunkCount - st.hunkChoices.size)
  }

  function remoteDisplayName(p: MergePreview): string {
    return p.isOverleaf ? `Overleaf (${p.remote}/${p.remoteBranch})` : `${p.remote}/${p.remoteBranch}`
  }

  function renderPreMergeView(p: MergePreview): void {
    titleEl.textContent = `Merge · ${p.localBranch} (${p.ahead}↑) ↔ ${p.remote}/${p.remoteBranch} (${p.behind}↓)`
    body.replaceChildren()
    footer.replaceChildren()

    if (p.blocked) {
      const blockedBox = document.createElement('div')
      blockedBox.className = 'lt-merge-callout is-warn'
      blockedBox.textContent = p.blocked
      body.append(blockedBox)
      const okBtn = document.createElement('button')
      okBtn.type = 'button'
      okBtn.className = 'lt-btn lt-btn-sm'
      okBtn.textContent = uiText('closeLabel')
      okBtn.addEventListener('click', () => close())
      footer.append(okBtn)
      return
    }

    const intro = document.createElement('div')
    intro.className = 'lt-merge-summary'
    intro.textContent =
      p.ahead > 0 && p.behind > 0
        ? `Your local branch "${p.localBranch}" (${p.ahead} commit ahead) and ${remoteDisplayName(p)} (${p.behind} commit behind) have diverged. Choose how to combine them into the final version:`
        : `Choose how to merge ${remoteDisplayName(p)} into "${p.localBranch}":`
    body.append(intro)

    // File overview grid
    if (p.remoteFiles.length > 0 || p.localFiles.length > 0) {
      const grid = document.createElement('div')
      grid.className = 'lt-merge-files-grid'

      const makeCol = (heading: string, files: string[], emptyText: string) => {
        const col = document.createElement('div')
        col.className = 'lt-merge-file-col'
        const h = document.createElement('div')
        h.className = 'lt-collab-sec-title'
        h.textContent = heading
        col.append(h)
        if (files.length === 0) {
          const empty = document.createElement('div')
          empty.className = 'lt-muted lt-merge-file-item'
          empty.textContent = emptyText
          col.append(empty)
        } else {
          for (const f of files.slice(0, 12)) {
            const item = document.createElement('div')
            item.className = p.overlappingFiles.includes(f)
              ? 'lt-merge-file-item is-overlap'
              : 'lt-merge-file-item'
            item.textContent = f
            col.append(item)
          }
          if (files.length > 12) {
            const more = document.createElement('div')
            more.className = 'lt-muted lt-merge-file-item'
            more.textContent = `+${files.length - 12} more`
            col.append(more)
          }
        }
        return col
      }

      grid.append(
        makeCol(`Local (${p.localBranch})`, p.localFiles, 'No committed local file changes'),
        makeCol(`Remote (${p.remote}/${p.remoteBranch})`, p.remoteFiles, 'No incoming remote file changes')
      )
      body.append(grid)
    }

    // Dirty overlap warning
    if (p.dirtyOverlapFiles.length > 0) {
      const warn = document.createElement('div')
      warn.className = 'lt-merge-callout is-warn'
      const warnTitle = document.createElement('div')
      warnTitle.className = 'lt-merge-callout-title'
      warnTitle.textContent = `Uncommitted edits overlap with ${p.remote}/${p.remoteBranch}: ${p.dirtyOverlapFiles.join(', ')}`
      warn.append(warnTitle)

      const warnDetail = document.createElement('div')
      warnDetail.className = 'lt-merge-callout-desc'
      warnDetail.textContent =
        p.dirtyOtherFiles.length > 0
          ? `Unrelated uncommitted files (${p.dirtyOtherFiles.join(', ')}) will be preserved untouched.`
          : 'Git cannot merge over uncommitted edits in the same file unless you replace them with remote or commit/revert first.'
      warn.append(warnDetail)

      const checkLabel = document.createElement('label')
      checkLabel.className = 'lt-merge-check'
      const cb = document.createElement('input')
      cb.type = 'checkbox'
      cb.checked = discardDirtyChecked
      cb.addEventListener('change', () => {
        discardDirtyChecked = cb.checked
      })
      checkLabel.append(
        cb,
        document.createTextNode(
          `Replace uncommitted edits in ${p.dirtyOverlapFiles.join(', ')} when using "${p.isOverleaf ? 'Use Overleaf as truth' : 'Use Remote as truth'}"`
        )
      )
      warn.append(checkLabel)
      body.append(warn)
    } else if (p.dirtyOtherFiles.length > 0) {
      const note = document.createElement('div')
      note.className = 'lt-merge-callout'
      note.textContent = `Uncommitted changes in ${p.dirtyOtherFiles.join(', ')} do not overlap with remote and will be kept.`
      body.append(note)
    }

    // Strategy cards
    const stratGrid = document.createElement('div')
    stratGrid.className = 'lt-merge-strategy-grid'

    const runStrategy = async (mode: MergeStrategy, allowDiscardDirty: boolean) => {
      if (busy) return
      busy = true
      setStatus('Merging…', 'running')
      render()
      try {
        const res = await options.onRunMerge(mode, { discardDirtyOverlap: allowDiscardDirty })
        if (res.ok) {
          setStatus('Merge completed cleanly.', 'ready')
          await options.onDone?.()
          close()
          return
        }
        if (res.conflictFiles && res.conflictFiles.length > 0) {
          preview = { ...(preview ?? p), inMerge: true, conflictFiles: res.conflictFiles }
          fileStates = buildFileStates(res.conflictFiles)
          activeFileRel = fileStates[0]?.file.rel ?? null
          editingHunks.clear()
          setStatus(res.message || 'Conflicts detected — choose what to keep for each section below.', 'idle')
          return
        }
        if (res.dirtyOverlap && res.dirtyOverlap.length > 0) {
          preview = await options.onLoadPreview()
          setStatus(
            res.message ||
              `Uncommitted edits in ${res.dirtyOverlap.join(', ')} blocked the merge. Use "${p.isOverleaf ? 'Use Overleaf as truth' : 'Use Remote as truth'}" with replace checked, or commit them first.`,
            'failed'
          )
          return
        }
        setStatus(res.message || 'Merge did not complete.', 'failed')
      } catch (err) {
        setStatus(err instanceof Error ? err.message : 'Merge failed.', 'failed')
      } finally {
        busy = false
        if (openState) render()
      }
    }

    const addStrategyCard = (
      heading: string,
      desc: string,
      btnText: string,
      primary: boolean,
      onClick: () => void
    ) => {
      const card = document.createElement('div')
      card.className = 'lt-merge-strategy-card'
      const textCol = document.createElement('div')
      textCol.className = 'lt-merge-strategy-text'
      const h = document.createElement('div')
      h.className = 'lt-merge-strategy-title'
      h.textContent = heading
      const d = document.createElement('div')
      d.className = 'lt-muted lt-merge-strategy-desc'
      d.textContent = desc
      textCol.append(h, d)
      const btn = document.createElement('button')
      btn.type = 'button'
      btn.className = primary ? 'lt-btn lt-btn-sm lt-primary-btn' : 'lt-btn lt-btn-sm'
      btn.textContent = btnText
      btn.disabled = busy
      btn.addEventListener('click', onClick)
      card.append(textCol, btn)
      stratGrid.append(card)
    }

    const remoteShort = p.isOverleaf ? 'Overleaf' : 'Remote'

    addStrategyCard(
      'Smart Merge (Combine Both)',
      'Automatically merges non-overlapping edits. If the same lines changed on both sides, opens the interactive conflict resolver so you can pick hunk by hunk.',
      'Smart Merge',
      p.dirtyOverlapFiles.length === 0,
      () => void runStrategy('merge', false)
    )

    addStrategyCard(
      `Use ${remoteShort} as Truth`,
      `Prefers ${p.remote}/${p.remoteBranch} on every overlapping change${p.dirtyOverlapFiles.length > 0 ? ' (and replaces overlapping uncommitted edits when checked above)' : ''}, while keeping non-overlapping local files intact.`,
      `Use ${remoteShort}`,
      p.dirtyOverlapFiles.length > 0,
      () => void runStrategy('theirs', p.dirtyOverlapFiles.length > 0 && discardDirtyChecked)
    )

    addStrategyCard(
      'Keep Local as Truth',
      `Merges ${p.remote}/${p.remoteBranch} history so you can push cleanly while keeping your local version on any overlapping hunks.`,
      'Keep Local',
      false,
      () => void runStrategy('ours', false)
    )

    body.append(stratGrid)

    const cancelBtn = document.createElement('button')
    cancelBtn.type = 'button'
    cancelBtn.className = 'lt-btn lt-btn-sm'
    cancelBtn.textContent = uiText('cancel')
    cancelBtn.disabled = busy
    cancelBtn.addEventListener('click', () => close())
    footer.append(cancelBtn)
  }

  function renderConflictResolverView(p: MergePreview): void {
    const totalRemaining = fileStates.reduce((acc, st) => acc + countFileRemaining(st), 0)
    const remoteShort = p.isOverleaf ? 'Overleaf' : 'Remote'
    titleEl.textContent = `Resolve Conflicts · ${p.localBranch} ↔ ${p.remote}/${p.remoteBranch}`
    body.replaceChildren()
    footer.replaceChildren()

    if (fileStates.length === 0) {
      const empty = document.createElement('div')
      empty.className = 'lt-merge-callout'
      empty.textContent = uiText('mergeNoRemainingConflicts')
      body.append(empty)
    } else {
      // File tabs bar
      const fileBar = document.createElement('div')
      fileBar.className = 'lt-conflict-file-bar'
      for (const st of fileStates) {
        const rem = countFileRemaining(st)
        const tab = document.createElement('button')
        tab.type = 'button'
        tab.className =
          st.file.rel === activeFileRel
            ? 'lt-conflict-file-tab is-active'
            : rem === 0
              ? 'lt-conflict-file-tab is-resolved'
              : 'lt-conflict-file-tab'
        const nameSpan = document.createElement('span')
        nameSpan.textContent = st.file.rel
        const badge = document.createElement('span')
        badge.className = rem === 0 ? 'lt-badge lt-badge-ok' : 'lt-badge'
        badge.textContent = rem === 0 ? '✓' : String(rem)
        tab.append(nameSpan, badge)
        tab.addEventListener('click', () => {
          activeFileRel = st.file.rel
          render()
        })
        fileBar.append(tab)
      }
      body.append(fileBar)

      const active = fileStates.find((s) => s.file.rel === activeFileRel) ?? fileStates[0]
      if (active) {
        activeFileRel = active.file.rel
        renderActiveFileConflicts(active, p, remoteShort)
      }
    }

    // Footer: Abort | progress | Apply & Complete Merge
    const abortBtn = document.createElement('button')
    abortBtn.type = 'button'
    abortBtn.className = 'lt-btn lt-btn-sm lt-danger-btn'
    abortBtn.textContent = uiText('mergeAbortBtn')
    abortBtn.disabled = busy
    abortBtn.addEventListener('click', () => void handleAbort())

    const prog = document.createElement('span')
    prog.className = 'lt-muted lt-merge-progress'
    prog.textContent =
      totalRemaining === 0
        ? 'All conflicts resolved — ready to finalize merge'
        : `${totalRemaining} conflict${totalRemaining === 1 ? '' : 's'} remaining`

    const applyBtn = document.createElement('button')
    applyBtn.type = 'button'
    applyBtn.className = 'lt-btn lt-btn-sm lt-primary-btn'
    applyBtn.textContent = uiText('mergeApplyCompleteBtn')
    applyBtn.disabled = busy || totalRemaining > 0
    applyBtn.addEventListener('click', () => void handleComplete())

    footer.append(abortBtn, prog, applyBtn)
  }

  function renderActiveFileConflicts(st: FileResolverState, p: MergePreview, remoteShort: string): void {
    const hunks = st.segments.filter((s): s is ConflictHunkSegment => s.kind === 'conflict')

    // Bulk file controls
    const bulkRow = document.createElement('div')
    bulkRow.className = 'lt-conflict-bulk-row'
    const bulkLabel = document.createElement('span')
    bulkLabel.className = 'lt-collab-sec-title'
    bulkLabel.textContent = `For entire file "${st.file.rel}":`

    const bulkBtns = document.createElement('div')
    bulkBtns.className = 'lt-row-gap'

    const pickAllTheirs = document.createElement('button')
    pickAllTheirs.type = 'button'
    pickAllTheirs.className = 'lt-btn lt-btn-sm lt-primary-btn'
    pickAllTheirs.textContent = `Use ${remoteShort} (${p.remote}/${p.remoteBranch})`
    pickAllTheirs.disabled = busy
    pickAllTheirs.addEventListener('click', () => {
      if (st.file.binary || hunks.length === 0) {
        st.wholeFilePick = 'theirs'
        st.wholeFileCustom = undefined
      } else {
        for (const h of hunks) st.hunkChoices.set(h.id, 'theirs')
      }
      render()
    })

    const pickAllOurs = document.createElement('button')
    pickAllOurs.type = 'button'
    pickAllOurs.className = 'lt-btn lt-btn-sm'
    pickAllOurs.textContent = `Keep Local (${p.localBranch})`
    pickAllOurs.disabled = busy
    pickAllOurs.addEventListener('click', () => {
      if (st.file.binary || hunks.length === 0) {
        st.wholeFilePick = 'ours'
        st.wholeFileCustom = undefined
      } else {
        for (const h of hunks) st.hunkChoices.set(h.id, 'ours')
      }
      render()
    })

    bulkBtns.append(pickAllTheirs, pickAllOurs)

    if (!st.file.binary && hunks.length > 0) {
      const pickAllBoth = document.createElement('button')
      pickAllBoth.type = 'button'
      pickAllBoth.className = 'lt-btn lt-btn-sm'
      pickAllBoth.textContent = uiText('mergeKeepBothBtn')
      pickAllBoth.disabled = busy
      pickAllBoth.addEventListener('click', () => {
        for (const h of hunks) st.hunkChoices.set(h.id, 'both')
        render()
      })
      bulkBtns.append(pickAllBoth)
    }

    bulkRow.append(bulkLabel, bulkBtns)
    body.append(bulkRow)

    // Binary or markerless conflict (e.g., modify/delete)
    if (st.file.binary || hunks.length === 0) {
      const box = document.createElement('div')
      box.className = 'lt-merge-callout'
      box.textContent = st.file.binary
        ? `Binary file conflict. Pick either ${remoteShort} or Local above.${st.wholeFilePick ? ` Selected: ${st.wholeFilePick === 'theirs' ? remoteShort : 'Local'}.` : ''}`
        : `This conflict has no inline markers (for example, modified on one side and deleted on the other). Choose ${remoteShort} or Local above.${st.wholeFilePick ? ` Selected: ${st.wholeFilePick === 'theirs' ? remoteShort : 'Local'}.` : ''}`
      body.append(box)
      return
    }

    // Per-hunk cards
    const list = document.createElement('div')
    list.className = 'lt-conflict-list'

    for (const hunk of hunks) {
      const choice = st.hunkChoices.get(hunk.id)
      const editKey = `${st.file.rel}:${hunk.id}`
      const isEditing = editingHunks.has(editKey)

      const card = document.createElement('div')
      card.className = choice ? 'lt-conflict-card is-resolved' : 'lt-conflict-card'

      const cardHead = document.createElement('div')
      cardHead.className = 'lt-conflict-card-head'
      const hTitle = document.createElement('span')
      hTitle.className = 'lt-conflict-hunk-title'
      hTitle.textContent = `Conflict #${hunk.id + 1} (line ${hunk.startLine})`

      const hActions = document.createElement('div')
      hActions.className = 'lt-row-gap'

      const mkBtn = (label: string, active: boolean, onClick: () => void) => {
        const b = document.createElement('button')
        b.type = 'button'
        b.className = active ? 'lt-seg-btn is-active' : 'lt-seg-btn'
        b.textContent = label
        b.disabled = busy
        b.addEventListener('click', onClick)
        return b
      }

      hActions.append(
        mkBtn(`Use ${remoteShort}`, choice === 'theirs', () => {
          editingHunks.delete(editKey)
          st.hunkChoices.set(hunk.id, 'theirs')
          render()
        }),
        mkBtn('Keep Local', choice === 'ours', () => {
          editingHunks.delete(editKey)
          st.hunkChoices.set(hunk.id, 'ours')
          render()
        }),
        mkBtn(uiText('mergeKeepBothBtn'), choice === 'both', () => {
          editingHunks.delete(editKey)
          st.hunkChoices.set(hunk.id, 'both')
          render()
        }),
        mkBtn('Edit', isEditing || typeof choice === 'object', () => {
          if (isEditing) {
            editingHunks.delete(editKey)
          } else {
            editingHunks.add(editKey)
            if (typeof choice !== 'object') {
              const seed = choice ? resolveHunkText(hunk, choice, st.eol) : hunk.theirs || hunk.ours
              st.hunkChoices.set(hunk.id, { custom: seed })
            }
          }
          render()
        })
      )

      cardHead.append(hTitle, hActions)
      card.append(cardHead)

      const cols = document.createElement('div')
      cols.className = 'lt-conflict-cols'

      const makeSide = (label: string, text: string, cls: string, selected: boolean) => {
        const side = document.createElement('div')
        side.className = selected ? `lt-conflict-side ${cls} is-selected` : `lt-conflict-side ${cls}`
        const hdr = document.createElement('div')
        hdr.className = 'lt-conflict-side-label'
        hdr.textContent = label
        const pre = document.createElement('pre')
        pre.className = 'lt-conflict-code'
        pre.textContent = text.length > 0 ? text : '(empty / deleted)'
        side.append(hdr, pre)
        return side
      }

      cols.append(
        makeSide(`Local (${p.localBranch})`, hunk.ours, 'is-ours', choice === 'ours' || choice === 'both'),
        makeSide(`${remoteShort} (${p.remote}/${p.remoteBranch})`, hunk.theirs, 'is-theirs', choice === 'theirs' || choice === 'both')
      )
      card.append(cols)

      if (isEditing) {
        const editWrap = document.createElement('div')
        editWrap.className = 'lt-conflict-edit-wrap'
        const editLbl = document.createElement('div')
        editLbl.className = 'lt-field-label'
        editLbl.textContent = uiText('mergeFinalTextLabel')
        const ta = document.createElement('textarea')
        ta.className = 'lt-input lt-conflict-textarea'
        ta.rows = Math.max(3, Math.min(12, ((typeof choice === 'object' ? choice.custom : hunk.theirs) || '').split('\n').length + 1))
        ta.value = typeof choice === 'object' ? choice.custom : ''
        ta.addEventListener('input', () => {
          st.hunkChoices.set(hunk.id, { custom: ta.value })
        })
        editWrap.append(editLbl, ta)
        card.append(editWrap)
      }

      list.append(card)
    }

    body.append(list)
  }

  async function handleAbort(): Promise<void> {
    if (busy) return
    busy = true
    setStatus('Aborting merge…', 'running')
    render()
    try {
      const res = await options.onResolveMerge('abort')
      if (res.ok) {
        await options.onDone?.()
        close()
      } else {
        setStatus(res.message || 'Could not abort merge.', 'failed')
      }
    } catch (err) {
      setStatus(err instanceof Error ? err.message : 'Abort failed.', 'failed')
    } finally {
      busy = false
      if (openState) render()
    }
  }

  async function handleComplete(): Promise<void> {
    if (busy) return
    const resolutions: Array<{ rel: string; text?: string; pick?: 'ours' | 'theirs' }> = []
    for (const st of fileStates) {
      if (!isFileResolved(st)) {
        setStatus(`Resolve all conflicts in ${st.file.rel} before completing.`, 'failed')
        return
      }
      if (st.file.binary || countConflictHunks(st.segments) === 0) {
        if (st.wholeFilePick) {
          resolutions.push({ rel: st.file.rel, pick: st.wholeFilePick })
        } else if (typeof st.wholeFileCustom === 'string') {
          resolutions.push({ rel: st.file.rel, text: st.wholeFileCustom })
        }
      } else {
        const assembled = assembleResolvedContent(st.segments, st.hunkChoices, st.eol)
        if (assembled === null) {
          setStatus(`Resolve all conflicts in ${st.file.rel} before completing.`, 'failed')
          return
        }
        resolutions.push({ rel: st.file.rel, text: assembled })
      }
    }

    busy = true
    setStatus('Applying resolutions and completing merge…', 'running')
    render()
    try {
      const res = await options.onResolveMerge('complete', resolutions)
      if (res.ok) {
        setStatus('Merge completed.', 'ready')
        await options.onDone?.()
        close()
      } else {
        setStatus(res.message || 'Could not complete merge.', 'failed')
      }
    } catch (err) {
      setStatus(err instanceof Error ? err.message : 'Failed to complete merge.', 'failed')
    } finally {
      busy = false
      if (openState) render()
    }
  }

  function render(): void {
    if (!preview) {
      body.replaceChildren()
      footer.replaceChildren()
      const loading = document.createElement('div')
      loading.className = 'lt-muted'
      loading.textContent = uiText('mergeInspectingDiff')
      body.append(loading)
      return
    }
    if (preview.inMerge || fileStates.length > 0) {
      renderConflictResolverView(preview)
    } else {
      renderPreMergeView(preview)
    }
  }

  async function open(initial?: { preview?: MergePreview; notice?: string }): Promise<void> {
    if (!backdrop.isConnected) document.body.append(backdrop)
    openState = true
    busy = false
    backdrop.hidden = false
    editingHunks.clear()
    discardDirtyChecked = true
    setStatus(initial?.notice ?? null, initial?.notice ? 'idle' : 'idle')
    preview = initial?.preview ?? null
    fileStates = preview?.conflictFiles ? buildFileStates(preview.conflictFiles) : []
    activeFileRel = fileStates[0]?.file.rel ?? null
    render()
    focusTrap?.destroy()
    focusTrap = mountDialogFocusTrap(dialog, {
      onClose: () => {
        if (!busy) close()
      }
    })
    requestAnimationFrame(() => focusTrap?.focusInitial())

    if (!initial?.preview) {
      try {
        const loaded = await options.onLoadPreview()
        if (!openState) return
        preview = loaded
        fileStates = loaded.inMerge ? buildFileStates(loaded.conflictFiles) : []
        activeFileRel = fileStates[0]?.file.rel ?? null
        render()
      } catch (err) {
        setStatus(err instanceof Error ? err.message : 'Failed to load merge preview.', 'failed')
      }
    }
  }

  function close(): void {
    if (!openState) return
    openState = false
    backdrop.hidden = true
    focusTrap?.destroy()
    focusTrap = null
  }

  backdrop.addEventListener('mousedown', (e) => {
    if (e.target === backdrop && !busy) close()
  })

  return {
    open,
    close,
    isOpen: () => openState,
    refreshLocale() {
      const mTitle = uiText('mergeModalTitle')
      dialog.setAttribute('aria-label', mTitle)
      if (!preview) titleEl.textContent = mTitle
      closeBtn.setAttribute('aria-label', uiText('closeNamed', { name: mTitle }))
      closeBtn.title = uiText('closeLabel')
      if (openState) render()
    },
    destroy() {
      focusTrap?.destroy()
      focusTrap = null
      backdrop.remove()
    }
  }
}
