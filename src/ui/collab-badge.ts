import { uiText } from '../i18n/index'
import type { CollabStatus, CollabTierOverride, GhOutboxEntry, ReviewSharing } from '../protocol'
import { createIcon } from './icons'
import { getPortalRoot, notifyFloatingPopupOpened, positionAnchoredPopup, unregisterFloatingPopup } from './portal'

export interface CollabBadgeOptions {
  onSetOverride: (override: CollabTierOverride) => Promise<void> | void
  onSetSharing: (sharing: ReviewSharing) => Promise<void> | void
  onFetch: () => Promise<void> | void
  onPull: (mode: 'ff-only' | 'merge') => Promise<void> | void
  onOpenMerge?: () => Promise<void> | void
  onOpenIgnoreManager?: (opts?: { initialScope?: 'gitignore' | 'local' | 'overleaf' }) => Promise<void> | void
  onRequestPush: () => Promise<void> | void
  onCommitReview: () => Promise<void> | void
  onMigrateReview: (dryRun: boolean) => Promise<void> | void
  onOpenWizard: () => void
  onMoveEmbeddedCredential?: (remote: string) => Promise<void> | void
  onSyncGithub?: () => Promise<void> | void
  onOutboxAction?: (opId: string | 'all', action: 'retry' | 'discard') => Promise<void> | void
  onLoadOutbox?: () => Promise<GhOutboxEntry[]>
  onOpenExternal?: (url: string) => void
}

export interface CollabBadgeController {
  element: HTMLElement
  setStatus(status: CollabStatus | null): void
  setOutboxEntries(entries: GhOutboxEntry[]): void
  closePopover(): void
  refreshLocale?(): void
  destroy(): void
}

function formatLastSynced(ts: number | null): string {
  if (!ts) return 'never'
  try {
    return new Date(ts).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })
  } catch {
    return ''
  }
}

export function formatBadgeSummary(status: CollabStatus): {
  text: string
  tone: 'neutral' | 'warning' | 'danger' | 'accent'
  tooltip: string
} {
  const parts: string[] = []
  let tone: 'neutral' | 'warning' | 'danger' | 'accent' = 'neutral'

  if (status.effective === 'personal') {
    parts.push(`● ${uiText('collabPersonal')}`)
  } else if (status.effective === 'overleaf') {
    let text = `⇅ ${uiText('collabOverleaf')}`
    if (status.sync && (status.sync.ahead > 0 || status.sync.behind > 0)) {
      text += ` · ${status.sync.ahead}↑ ${status.sync.behind}↓`
    }
    parts.push(text)
    if (status.readiness === 'needs-setup') tone = 'warning'
  } else {
    const isGh = status.provider === 'github' || status.provider === 'ghe'
    let text = isGh ? `⎇ ${uiText('collabGitHub')}` : `⎇ ${uiText('collabGit')}`
    if (isGh && status.github) {
      if (status.github.pr) {
        text += ` · PR #${status.github.pr.number}`
      } else if (status.github.authed) {
        text += ' · link PR'
        tone = 'accent'
      } else {
        tone = 'warning'
      }
    }
    if (status.sync && (status.sync.ahead > 0 || status.sync.behind > 0)) {
      text += ` · ${status.sync.ahead}↑ ${status.sync.behind}↓`
    }
    parts.push(text)
  }

  if (status.inMerge) {
    parts.push('Conflicts')
    tone = 'warning'
  } else if (status.readiness === 'degraded') {
    parts.push(uiText('collabOffline'))
    tone = 'warning'
  } else if (status.readiness === 'error') {
    tone = 'danger'
  } else if (status.readiness === 'needs-setup' && tone === 'neutral') {
    tone = 'warning'
  }

  const lastSynced = status.sync?.fetchedAt ?? status.github?.lastSyncAt ?? null
  const tooltip = [
    status.reason,
    lastSynced ? uiText('collabLastSynced', { time: formatLastSynced(lastSynced) }) : null
  ]
    .filter(Boolean)
    .join(' · ')

  return { text: parts.join(' · '), tone, tooltip }
}

export function createCollabBadge(options: CollabBadgeOptions): CollabBadgeController {
  const root = document.createElement('div')
  root.className = 'lt-collab-wrap'

  const pill = document.createElement('button')
  pill.type = 'button'
  pill.className = 'lt-collab-pill is-neutral'
  pill.setAttribute('aria-haspopup', 'dialog')
  pill.setAttribute('aria-expanded', 'false')
  pill.hidden = true

  const pillDot = document.createElement('span')
  pillDot.className = 'lt-collab-dot'
  pillDot.setAttribute('aria-hidden', 'true')

  const pillLabel = document.createElement('span')
  pillLabel.className = 'lt-collab-label'
  pill.append(pillDot, pillLabel)

  const popover = document.createElement('div')
  popover.className = 'lt-collab-popover'
  popover.setAttribute('role', 'dialog')
  popover.setAttribute('aria-label', uiText('collabModeOverride'))
  popover.hidden = true

  root.append(pill, popover)

  let currentStatus: CollabStatus | null = null
  let outboxEntries: GhOutboxEntry[] = []
  let popoverOpen = false
  let destroyed = false
  const popupToken = {}
  const busyKeys = new Set<string>()

  function runGuarded(key: string, btn: HTMLButtonElement, fn: () => Promise<void> | void): void {
    if (busyKeys.has(key) || btn.disabled) return
    busyKeys.add(key)
    btn.disabled = true
    btn.setAttribute('aria-busy', 'true')
    void Promise.resolve()
      .then(() => fn())
      .catch(() => undefined)
      .finally(() => {
        busyKeys.delete(key)
        if (destroyed) return
        if (popoverOpen && !popover.contains(btn)) {
          const activeEl = typeof document !== 'undefined' ? (document.activeElement as HTMLElement | null) : null
          const activeKey = activeEl && popover.contains(activeEl) ? activeEl.dataset?.collabActionKey : undefined
          renderPopover()
          positionPopover()
          if (activeKey) {
            const replacement = Array.from(popover.querySelectorAll<HTMLButtonElement>('button')).find(
              (b) => b.dataset?.collabActionKey === activeKey
            )
            replacement?.focus()
          }
        } else {
          btn.disabled = false
          btn.removeAttribute('aria-busy')
        }
      })
  }

  function closePopover(): void {
    if (!popoverOpen) return
    popoverOpen = false
    unregisterFloatingPopup(popupToken)
    popover.hidden = true
    pill.setAttribute('aria-expanded', 'false')
    if (popover.parentElement !== root) root.append(popover)
  }

  function renderPopover(): void {
    popover.textContent = ''
    if (!currentStatus) return
    const st = currentStatus

    // 1. Reason & branch info
    const reasonBox = document.createElement('div')
    reasonBox.className = 'lt-collab-section'
    const reasonTitle = document.createElement('div')
    reasonTitle.className = 'lt-collab-reason'
    reasonTitle.textContent = st.reason || uiText('collabPersonal')
    reasonBox.append(reasonTitle)

    const targetOverleafBranch = st.sync?.remoteBranch || 'master'
    if (st.effective === 'overleaf' && st.overleaf?.remoteName && st.branch && st.branch !== targetOverleafBranch) {
      const branchNote = document.createElement('div')
      branchNote.className = 'lt-muted lt-collab-sub'
      branchNote.textContent = `Local branch ${st.branch} → Overleaf ${targetOverleafBranch}`
      reasonBox.append(branchNote)
    }
    if (st.message) {
      const msgEl = document.createElement('div')
      msgEl.className = 'lt-collab-msg lt-muted'
      msgEl.textContent = st.message
      reasonBox.append(msgEl)
    }
    popover.append(reasonBox)

    // Embedded credential warning
    const embedded = st.remotes.find((r) => r.hadEmbeddedCredential)
    if (embedded && options.onMoveEmbeddedCredential) {
      const credRow = document.createElement('div')
      credRow.className = 'lt-collab-section'
      const moveBtn = document.createElement('button')
      moveBtn.type = 'button'
      moveBtn.className = 'lt-btn lt-btn-sm lt-primary-btn'
      moveBtn.textContent = uiText('collabMoveCredential')
      moveBtn.disabled = busyKeys.has('moveCred')
      moveBtn.addEventListener('click', () => {
        runGuarded('moveCred', moveBtn, () => options.onMoveEmbeddedCredential?.(embedded.name))
      })
      credRow.append(moveBtn)
      popover.append(credRow)
    }

    // 2. Mode override radios
    const modeSec = document.createElement('div')
    modeSec.className = 'lt-collab-section'
    const modeHdr = document.createElement('div')
    modeHdr.className = 'lt-collab-sec-title'
    modeHdr.textContent = uiText('collabModeOverride')
    const modeGrid = document.createElement('div')
    modeGrid.className = 'lt-collab-radios'
    const overrides: Array<{ id: CollabTierOverride; label: string }> = [
      { id: 'auto', label: uiText('collabModeAuto') },
      { id: 'personal', label: uiText('collabPersonal') },
      { id: 'overleaf', label: uiText('collabOverleaf') },
      { id: 'shared', label: uiText('collabGit') }
    ]
    for (const ov of overrides) {
      const btn = document.createElement('button')
      btn.type = 'button'
      btn.className = st.override === ov.id ? 'lt-seg-btn is-active' : 'lt-seg-btn'
      btn.textContent = ov.label
      btn.disabled = busyKeys.has('override')
      btn.addEventListener('click', () => {
        runGuarded('override', btn, () => options.onSetOverride(ov.id))
      })
      modeGrid.append(btn)
    }
    modeSec.append(modeHdr, modeGrid)
    popover.append(modeSec)

    // 3. Setup & Ignore Rules CTA
    if (st.readiness === 'needs-setup' || st.effective !== 'personal' || st.isGitRepo) {
      const setupRow = document.createElement('div')
      setupRow.className = 'lt-collab-section lt-row-gap'
      if (st.readiness === 'needs-setup' || st.effective !== 'personal') {
        const setupBtn = document.createElement('button')
        setupBtn.type = 'button'
        setupBtn.className = st.readiness === 'needs-setup' ? 'lt-btn lt-btn-sm lt-primary-btn' : 'lt-btn lt-btn-sm'
        setupBtn.textContent = uiText('collabSetup')
        setupBtn.addEventListener('click', () => {
          closePopover()
          options.onOpenWizard()
        })
        setupRow.append(setupBtn)
      }
      if (st.isGitRepo && options.onOpenIgnoreManager) {
        const ignoreBtn = document.createElement('button')
        ignoreBtn.type = 'button'
        ignoreBtn.className = 'lt-btn lt-btn-sm'
        ignoreBtn.textContent = uiText('reviewIgnoreRulesEllipsis')
        ignoreBtn.addEventListener('click', () => {
          closePopover()
          void Promise.resolve(
            options.onOpenIgnoreManager?.({
              initialScope: st.effective === 'overleaf' ? 'overleaf' : 'gitignore'
            })
          ).catch(() => undefined)
        })
        setupRow.append(ignoreBtn)
      }
      if (setupRow.childElementCount > 0) popover.append(setupRow)
    }

    // 4. Git Sync controls (when sync capability exists)
    if (st.capabilities.includes('sync') || st.sync) {
      const syncSec = document.createElement('div')
      syncSec.className = 'lt-collab-section'
      const syncInfo = document.createElement('div')
      syncInfo.className = 'lt-row-between'
      const countsEl = document.createElement('span')
      countsEl.className = 'lt-collab-sync-counts'
      const uncSuffix =
        typeof st.uncommittedCount === 'number' && st.uncommittedCount > 0
          ? ` · ${st.uncommittedCount} uncommitted`
          : ''
      countsEl.textContent = st.sync
        ? `${st.sync.remote}/${st.sync.remoteBranch} · ${st.sync.ahead}↑ ${st.sync.behind}↓${uncSuffix}`
        : uiText('collabFetch')
      const timeEl = document.createElement('span')
      timeEl.className = 'lt-muted'
      timeEl.textContent = st.sync?.fetchedAt ? formatLastSynced(st.sync.fetchedAt) : ''
      syncInfo.append(countsEl, timeEl)

      const syncBtns = document.createElement('div')
      syncBtns.className = 'lt-row-gap'

      const fetchBtn = document.createElement('button')
      fetchBtn.type = 'button'
      fetchBtn.className = 'lt-btn lt-btn-sm'
      fetchBtn.dataset.collabActionKey = 'fetch'
      fetchBtn.append(createIcon('refresh'), document.createTextNode(uiText('collabFetch')))
      fetchBtn.disabled = busyKeys.has('fetch')
      fetchBtn.addEventListener('click', () => {
        runGuarded('fetch', fetchBtn, () => options.onFetch())
      })

      const pullBtn = document.createElement('button')
      pullBtn.type = 'button'
      pullBtn.className = 'lt-btn lt-btn-sm'
      pullBtn.dataset.collabActionKey = 'pull'
      pullBtn.textContent = uiText('collabPull')
      pullBtn.disabled = busyKeys.has('pull')
      pullBtn.addEventListener('click', () => {
        runGuarded('pull', pullBtn, () => options.onPull('ff-only'))
      })

      const diverged = Boolean(st.sync && st.sync.ahead > 0 && st.sync.behind > 0)
      const mergeBtn = document.createElement('button')
      mergeBtn.type = 'button'
      mergeBtn.className = st.inMerge || diverged ? 'lt-btn lt-btn-sm lt-primary-btn' : 'lt-btn lt-btn-sm'
      mergeBtn.textContent = st.inMerge ? 'Resolve conflicts' : uiText('collabPullMerge')
      mergeBtn.disabled = busyKeys.has('merge')
      mergeBtn.addEventListener('click', () => {
        closePopover()
        if (options.onOpenMerge) {
          runGuarded('merge', mergeBtn, () => options.onOpenMerge?.())
        } else {
          runGuarded('merge', mergeBtn, () => options.onPull('merge'))
        }
      })

      const pushBtn = document.createElement('button')
      pushBtn.type = 'button'
      pushBtn.className = st.inMerge || diverged ? 'lt-btn lt-btn-sm' : 'lt-btn lt-btn-sm lt-primary-btn'
      pushBtn.textContent = uiText('collabPush')
      pushBtn.disabled = busyKeys.has('push')
      pushBtn.addEventListener('click', () => {
        closePopover()
        runGuarded('push', pushBtn, () => options.onRequestPush())
      })

      syncBtns.append(fetchBtn, pullBtn, mergeBtn, pushBtn)
      syncSec.append(syncInfo, syncBtns)
      popover.append(syncSec)
    }

    // 5. GitHub PR & Outbox section
    if ((st.provider === 'github' || st.provider === 'ghe') && st.github) {
      const ghSec = document.createElement('div')
      ghSec.className = 'lt-collab-section'
      const ghHdr = document.createElement('div')
      ghHdr.className = 'lt-collab-sec-title'
      ghHdr.textContent = uiText('collabGitHub')
      ghSec.append(ghHdr)

      if (st.github.pr) {
        const pr = st.github.pr
        const prRow = document.createElement('div')
        prRow.className = 'lt-row-between'
        const prTitle = document.createElement('span')
        prTitle.className = 'lt-collab-pr-title'
        prTitle.textContent = `PR #${pr.number}: ${pr.title}`
        prRow.append(prTitle)

        if (/^https?:\/\//i.test(pr.url)) {
          const openLink = document.createElement('button')
          openLink.type = 'button'
          openLink.className = 'lt-btn lt-btn-sm'
          openLink.append(createIcon('external'), document.createTextNode(uiText('ghOpenOnGithub')))
          openLink.addEventListener('click', () => {
            if (options.onOpenExternal) options.onOpenExternal(pr.url)
            else void orca.shell?.openExternal(pr.url).catch(() => undefined)
          })
          prRow.append(openLink)
        }
        ghSec.append(prRow)
      }

      const ghActions = document.createElement('div')
      ghActions.className = 'lt-row-gap'
      if (options.onSyncGithub && st.github.pr) {
        const syncGhBtn = document.createElement('button')
        syncGhBtn.type = 'button'
        syncGhBtn.className = 'lt-btn lt-btn-sm'
        syncGhBtn.textContent = uiText('ghSyncNow')
        syncGhBtn.disabled = busyKeys.has('ghSync')
        syncGhBtn.addEventListener('click', () => {
          runGuarded('ghSync', syncGhBtn, () => options.onSyncGithub?.())
        })
        ghActions.append(syncGhBtn)
      }
      const wizardPrBtn = document.createElement('button')
      wizardPrBtn.type = 'button'
      wizardPrBtn.className = 'lt-btn lt-btn-sm'
      wizardPrBtn.textContent = st.github.pr ? uiText('ghLinkPr') : uiText('ghCreateReviewPr')
      wizardPrBtn.addEventListener('click', () => {
        closePopover()
        options.onOpenWizard()
      })
      ghActions.append(wizardPrBtn)
      ghSec.append(ghActions)

      if (st.outbox.pending > 0 || st.outbox.failed > 0 || outboxEntries.length > 0) {
        const outboxBox = document.createElement('div')
        outboxBox.className = 'lt-collab-outbox'
        const summary = document.createElement('div')
        summary.className = 'lt-row-between'
        const sumText = document.createElement('span')
        sumText.textContent = uiText('collabOutboxStatus', {
          pending: st.outbox.pending,
          failed: st.outbox.failed
        })
        summary.append(sumText)
        if (options.onOutboxAction) {
          const retryBtn = document.createElement('button')
          retryBtn.type = 'button'
          retryBtn.className = 'lt-btn lt-btn-sm'
          retryBtn.textContent = uiText('collabOutboxRetry')
          retryBtn.disabled = busyKeys.has('outbox:all')
          retryBtn.addEventListener('click', () => {
            runGuarded('outbox:all', retryBtn, () => options.onOutboxAction?.('all', 'retry'))
          })
          summary.append(retryBtn)
        }
        outboxBox.append(summary)

        for (const entry of outboxEntries.slice(0, 5)) {
          const row = document.createElement('div')
          row.className = 'lt-collab-outbox-row lt-row-between'
          const txt = document.createElement('span')
          txt.className = 'lt-muted'
          txt.textContent = `${entry.kind}: ${entry.summary}${entry.lastError ? ` (${entry.lastError})` : ''}`
          row.append(txt)
          if (options.onOutboxAction) {
            const discardBtn = document.createElement('button')
            discardBtn.type = 'button'
            discardBtn.className = 'lt-btn lt-btn-sm'
            discardBtn.textContent = uiText('collabOutboxDiscard')
            const outboxKey = `outbox:${entry.opId}`
            discardBtn.disabled = busyKeys.has(outboxKey)
            discardBtn.addEventListener('click', () => {
              runGuarded(outboxKey, discardBtn, () => options.onOutboxAction?.(entry.opId, 'discard'))
            })
            row.append(discardBtn)
          }
          outboxBox.append(row)
        }
        ghSec.append(outboxBox)
      }

      popover.append(ghSec)
    }

    // 6. Review sharing, migration & commit review notes
    const revSec = document.createElement('div')
    revSec.className = 'lt-collab-section'
    const sharingRow = document.createElement('div')
    sharingRow.className = 'lt-row-gap'
    const privBtn = document.createElement('button')
    privBtn.type = 'button'
    privBtn.className = st.review.sharing === 'private' ? 'lt-seg-btn is-active' : 'lt-seg-btn'
    privBtn.textContent = uiText('collabSharingPrivate')
    privBtn.disabled = busyKeys.has('sharing')
    privBtn.addEventListener('click', () => {
      runGuarded('sharing', privBtn, () => options.onSetSharing('private'))
    })
    const shBtn = document.createElement('button')
    shBtn.type = 'button'
    shBtn.className = st.review.sharing === 'shared' ? 'lt-seg-btn is-active' : 'lt-seg-btn'
    shBtn.textContent = uiText('collabSharingShared')
    shBtn.disabled = busyKeys.has('sharing')
    shBtn.addEventListener('click', () => {
      runGuarded('sharing', shBtn, () => options.onSetSharing('shared'))
    })
    sharingRow.append(privBtn, shBtn)
    revSec.append(sharingRow)

    const revBtns = document.createElement('div')
    revBtns.className = 'lt-row-gap'
    if (st.review.uncommitted > 0 && st.isGitRepo) {
      const commitBtn = document.createElement('button')
      commitBtn.type = 'button'
      commitBtn.className = 'lt-btn lt-btn-sm'
      commitBtn.textContent = uiText('collabCommitReviewNotes', { n: st.review.uncommitted })
      commitBtn.disabled = busyKeys.has('commitReview')
      commitBtn.addEventListener('click', () => {
        runGuarded('commitReview', commitBtn, () => options.onCommitReview())
      })
      revBtns.append(commitBtn)
    }
    if (st.review.layout === 'legacy' || st.review.layout === 'mixed') {
      const previewBtn = document.createElement('button')
      previewBtn.type = 'button'
      previewBtn.className = 'lt-btn lt-btn-sm'
      previewBtn.textContent = uiText('collabMigratePreview')
      previewBtn.disabled = busyKeys.has('migrate')
      previewBtn.addEventListener('click', () => {
        runGuarded('migrate', previewBtn, () => options.onMigrateReview(true))
      })
      const runMigBtn = document.createElement('button')
      runMigBtn.type = 'button'
      runMigBtn.className = 'lt-btn lt-btn-sm'
      runMigBtn.textContent = uiText('collabMigrateRun')
      runMigBtn.disabled = busyKeys.has('migrate')
      runMigBtn.addEventListener('click', () => {
        runGuarded('migrate', runMigBtn, () => options.onMigrateReview(false))
      })
      revBtns.append(previewBtn, runMigBtn)
    }
    if (revBtns.childElementCount > 0) revSec.append(revBtns)
    popover.append(revSec)
  }

  function positionPopover(): void {
    if (!popoverOpen) return
    const portal = getPortalRoot(root)
    if (popover.parentElement !== portal) portal.append(popover)
    positionAnchoredPopup(popover, pill, { align: 'left', gap: 6, margin: 8 })
  }

  function setStatus(status: CollabStatus | null): void {
    currentStatus = status
    if (!status) {
      pill.hidden = true
      closePopover()
      return
    }
    pill.hidden = false
    const summary = formatBadgeSummary(status)
    pill.className = `lt-collab-pill is-${summary.tone}`
    pillLabel.textContent = summary.text
    pill.title = summary.tooltip
    if (popoverOpen) {
      renderPopover()
      positionPopover()
    }
  }

  pill.addEventListener('click', () => {
    if (popoverOpen) {
      closePopover()
      return
    }
    notifyFloatingPopupOpened(popupToken, closePopover)
    popoverOpen = true
    popover.hidden = false
    pill.setAttribute('aria-expanded', 'true')
    renderPopover()
    positionPopover()
    if (options.onLoadOutbox && (currentStatus?.provider === 'github' || currentStatus?.provider === 'ghe')) {
      void options
        .onLoadOutbox()
        .then((entries) => {
          outboxEntries = entries
          if (popoverOpen) {
            renderPopover()
            positionPopover()
          }
        })
        .catch(() => undefined)
    }
  })

  const onDocClick = (e: MouseEvent) => {
    if (!popoverOpen) return
    const target = e.target as Node | null
    if (target && !root.contains(target) && !popover.contains(target)) {
      closePopover()
    }
  }
  const onDocKeyDown = (e: KeyboardEvent) => {
    if (popoverOpen && e.key === 'Escape') {
      e.preventDefault()
      closePopover()
      pill.focus()
    }
  }
  const onWindowResize = () => {
    if (popoverOpen) positionPopover()
  }
  document.addEventListener('mousedown', onDocClick)
  document.addEventListener('keydown', onDocKeyDown)
  window.addEventListener('resize', onWindowResize)

  return {
    element: root,
    setStatus,
    setOutboxEntries(entries) {
      outboxEntries = entries
      if (popoverOpen) {
        renderPopover()
        positionPopover()
      }
    },
    closePopover,
    refreshLocale() {
      popover.setAttribute('aria-label', uiText('collabModeOverride'))
      setStatus(currentStatus)
    },
    destroy() {
      destroyed = true
      unregisterFloatingPopup(popupToken)
      document.removeEventListener('mousedown', onDocClick)
      document.removeEventListener('keydown', onDocKeyDown)
      window.removeEventListener('resize', onWindowResize)
      popover.remove()
      root.remove()
    }
  }
}
