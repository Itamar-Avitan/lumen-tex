import { copyTextToClipboard } from '../clipboard'
import { uiText } from '../i18n/index'
import type { CollabStatus, GithubPrRef, Loc, ReviewSharing } from '../protocol'
import { createIcon } from './icons'

export interface CollabWizardSecrets {
  set(key: string, value: string): Promise<void>
  delete(key: string): Promise<void>
}

export interface CollabWizardOptions {
  getLoc: () => Loc
  secrets?: CollabWizardSecrets
  openExternal?: (url: string) => Promise<unknown> | void
  request?: typeof orca.plugin.request
  onStatusUpdated?: (status: CollabStatus) => void
  onClose?: () => void
}

export interface CollabWizardController {
  open(status: CollabStatus): void
  update(status: CollabStatus): void
  close(): void
  isOpen(): boolean
  destroy(): void
}

const OVERLEAF_SETTINGS_URL = 'https://www.overleaf.com/user/settings'

export function createCollabWizard(options: CollabWizardOptions): CollabWizardController {
  const secretsApi = (): CollabWizardSecrets | undefined =>
    options.secrets ?? (typeof orca !== 'undefined' ? orca.secrets : undefined)
  const requestApi = (): typeof orca.plugin.request => options.request ?? orca.plugin.request
  const openUrl = (url: string) => {
    if (!/^https?:\/\//i.test(url)) return
    if (options.openExternal) {
      void options.openExternal(url)
    } else if (typeof orca !== 'undefined') {
      void orca.shell?.openExternal(url).catch(() => undefined)
    }
  }

  const backdrop = document.createElement('div')
  backdrop.className = 'lt-wizard-backdrop'
  backdrop.hidden = true

  const dialog = document.createElement('div')
  dialog.className = 'lt-wizard-dialog'
  dialog.setAttribute('role', 'dialog')
  dialog.setAttribute('aria-modal', 'true')
  dialog.setAttribute('aria-label', uiText('collabWizardTitle'))

  const header = document.createElement('div')
  header.className = 'lt-drawer-header'
  const title = document.createElement('span')
  title.className = 'lt-drawer-title'
  title.textContent = uiText('collabWizardTitle')
  const spacer = document.createElement('span')
  spacer.className = 'lt-spacer'
  const closeBtn = document.createElement('button')
  closeBtn.type = 'button'
  closeBtn.className = 'lt-icon-btn'
  closeBtn.setAttribute('aria-label', uiText('closeNamed', { name: uiText('collabWizardTitle') }))
  closeBtn.title = uiText('closeLabel')
  closeBtn.append(createIcon('close'))
  closeBtn.addEventListener('click', close)
  header.append(title, spacer, closeBtn)

  const body = document.createElement('div')
  body.className = 'lt-wizard-body'

  const statusLine = document.createElement('div')
  statusLine.className = 'lt-inline-status'
  statusLine.hidden = true

  dialog.append(header, body, statusLine)
  backdrop.append(dialog)

  let openState = false
  let currentStatus: CollabStatus | null = null
  let prList: GithubPrRef[] = []

  function showMessage(text: string | null, tone: 'idle' | 'running' | 'ready' | 'failed' = 'idle'): void {
    if (!text) {
      statusLine.hidden = true
      statusLine.textContent = ''
      return
    }
    statusLine.hidden = false
    statusLine.className = `lt-inline-status is-${tone}`
    statusLine.textContent = text
  }

  function makeStep(num: number, heading: string, done?: boolean): HTMLDivElement {
    const step = document.createElement('div')
    step.className = 'lt-wizard-step'
    const hdr = document.createElement('div')
    hdr.className = 'lt-wizard-step-head'
    const badge = document.createElement('span')
    badge.className = done ? 'lt-badge lt-badge-ok' : 'lt-badge'
    badge.textContent = done ? `✓ ${num}` : String(num)
    const label = document.createElement('span')
    label.className = 'lt-wizard-step-title'
    label.textContent = heading
    hdr.append(badge, label)
    step.append(hdr)
    return step
  }

  function makeCopyCommand(cmd: string): HTMLDivElement {
    const row = document.createElement('div')
    row.className = 'lt-wizard-cmd-row'
    const code = document.createElement('code')
    code.className = 'lt-wizard-cmd'
    code.textContent = cmd
    const copyBtn = document.createElement('button')
    copyBtn.type = 'button'
    copyBtn.className = 'lt-btn lt-btn-sm'
    copyBtn.setAttribute('aria-label', `${uiText('collabCopyCommand')}: ${cmd}`)
    copyBtn.append(createIcon('copy'), document.createTextNode(uiText('collabCopyCommand')))
    copyBtn.addEventListener('click', () => {
      void copyTextToClipboard(cmd).then((copied) => {
        if (copied) showMessage('Copied command to clipboard.', 'ready')
      })
    })
    row.append(code, copyBtn)
    return row
  }

  async function recheck(): Promise<void> {
    showMessage(uiText('collabCheckingStatus'), 'running')
    try {
      const next = await requestApi()('collab.detect', { ...options.getLoc(), refresh: true })
      currentStatus = next
      options.onStatusUpdated?.(next)
      render()
      showMessage(null)
    } catch (err) {
      showMessage(err instanceof Error ? err.message : String(err), 'failed')
    }
  }

  function renderOverleafFlow(st: CollabStatus): void {
    const ol = st.overleaf
    const step1 = makeStep(
      1,
      ol?.projectId
        ? uiText('overleafConfigured', { id: ol.projectId })
        : uiText('overleafNotConfigured'),
      Boolean(ol?.projectId)
    )
    if (ol?.protection === 'unavailable') {
      const warn = document.createElement('div')
      warn.className = 'lt-drift-warning'
      warn.textContent = uiText('overleafSecretUnavailable')
      step1.append(warn)
    }
    body.append(step1)

    const step2 = makeStep(2, uiText('overleafOpenTokenSettings'), Boolean(ol?.hasToken))
    const openSettingsBtn = document.createElement('button')
    openSettingsBtn.type = 'button'
    openSettingsBtn.className = 'lt-btn lt-btn-sm'
    openSettingsBtn.append(createIcon('external'), document.createTextNode(uiText('overleafOpenTokenSettings')))
    openSettingsBtn.addEventListener('click', () => openUrl(OVERLEAF_SETTINGS_URL))
    step2.append(openSettingsBtn)
    body.append(step2)

    // Step 3: Token saved directly via frame orca.secrets.set('overleaf_git_token', value) — NEVER via RPC
    const step3 = makeStep(3, uiText('overleafSetToken'), Boolean(ol?.hasToken))
    const tokenRow = document.createElement('div')
    tokenRow.className = 'lt-row-gap'
    const tokenInput = document.createElement('input')
    tokenInput.type = 'password'
    tokenInput.className = 'lt-input'
    tokenInput.autocomplete = 'off'
    tokenInput.placeholder = ol?.hasToken
      ? uiText('overleafTokenSavedPlaceholder')
      : uiText('overleafTokenPastePlaceholder')
    tokenInput.setAttribute('aria-label', uiText('overleafSetToken'))

    const saveTokenBtn = document.createElement('button')
    saveTokenBtn.type = 'button'
    saveTokenBtn.className = 'lt-btn lt-btn-sm lt-primary-btn'
    saveTokenBtn.textContent = uiText('overleafSaveVerifyBtn')
    saveTokenBtn.addEventListener('click', async () => {
      const val = tokenInput.value.trim()
      const sec = secretsApi()
      if (!val || !sec) return
      if (ol?.protection === 'unavailable') {
        showMessage(uiText('overleafSecretUnavailable'), 'failed')
        return
      }
      showMessage(uiText('collabSavingToken'), 'running')
      try {
        // S4: Write directly to orca.secrets in frame; NEVER send secret over plugin.request
        await sec.set('overleaf_git_token', val)
        tokenInput.value = ''
        const verify = await requestApi()('collab.verifyOverleafToken', options.getLoc())
        if (!verify.ok) {
          showMessage(verify.message || uiText('collabVerifyFailed'), 'failed')
        } else {
          showMessage(uiText('collabTokenVerified'), 'ready')
        }
        await recheck()
      } catch (err) {
        showMessage(err instanceof Error ? err.message : String(err), 'failed')
      }
    })

    const clearTokenBtn = document.createElement('button')
    clearTokenBtn.type = 'button'
    clearTokenBtn.className = 'lt-btn lt-btn-sm'
    clearTokenBtn.textContent = uiText('overleafSaveClear')
    clearTokenBtn.hidden = !ol?.hasToken
    clearTokenBtn.addEventListener('click', async () => {
      await secretsApi()?.delete('overleaf_git_token').catch(() => undefined)
      await recheck()
    })

    tokenRow.append(tokenInput, saveTokenBtn, clearTokenBtn)
    step3.append(tokenRow)
    body.append(step3)

    // Step 4: Sharing (Private recommended for Overleaf)
    const step4 = makeStep(4, uiText('collabSharingPrivate'), st.review.sharing === 'private')
    const shareRow = document.createElement('div')
    shareRow.className = 'lt-row-gap'
    shareRow.setAttribute('role', 'group')
    shareRow.setAttribute('aria-label', uiText('collabSharingPrivate'))
    const mkShareBtn = (mode: ReviewSharing, label: string) => {
      const b = document.createElement('button')
      b.type = 'button'
      b.className = st.review.sharing === mode ? 'lt-seg-btn is-active' : 'lt-seg-btn'
      b.setAttribute('aria-pressed', String(st.review.sharing === mode))
      b.textContent = label
      b.addEventListener('click', async () => {
        await requestApi()('review.setSharing', { ...options.getLoc(), sharing: mode })
        await recheck()
      })
      return b
    }
    shareRow.append(
      mkShareBtn('private', uiText('collabRecommended', { label: uiText('collabSharingPrivate') })),
      mkShareBtn('shared', uiText('collabSharingShared'))
    )
    step4.append(shareRow)
    body.append(step4)
  }

  function renderGithubFlow(st: CollabStatus): void {
    const gh = st.github
    const host = st.remotes.find((r) => r.kind === 'github' || r.kind === 'ghe')?.host ?? 'github.com'

    // Step 1: gh CLI
    const step1 = makeStep(1, uiText('collabGhCliLabel'), Boolean(gh?.ghFound))
    if (st.isRemoteWorkspace && gh?.runner === 'local') {
      const locality = document.createElement('div')
      locality.className = 'lt-muted'
      locality.textContent = `GitHub via this Mac${gh.login ? ` (gh: @${gh.login})` : ''} · git on remote host`
      step1.append(locality)
    }
    if (!gh?.ghFound) {
      step1.append(makeCopyCommand('brew install gh'))
    }
    body.append(step1)

    // Step 2: gh auth
    const step2 = makeStep(
      2,
      gh?.authed ? uiText('collabGhAuthAs', { login: gh.login ?? 'user' }) : uiText('collabGhAuthPrompt'),
      Boolean(gh?.authed)
    )
    if (!gh?.authed) {
      const cmd = host === 'github.com' ? 'gh auth login' : `gh auth login --hostname ${host}`
      step2.append(makeCopyCommand(cmd))
    }
    const recheckBtn = document.createElement('button')
    recheckBtn.type = 'button'
    recheckBtn.className = 'lt-btn lt-btn-sm'
    recheckBtn.textContent = uiText('collabRecheck')
    recheckBtn.addEventListener('click', () => {
      void recheck()
    })
    step2.append(recheckBtn)
    body.append(step2)

    // Step 3: Link or create PR
    const step3 = makeStep(3, gh?.pr ? `Linked to PR #${gh.pr.number}` : uiText('ghLinkPr'), Boolean(gh?.pr))
    if (gh?.pr) {
      const curPr = document.createElement('div')
      curPr.className = 'lt-row-between'
      const prTitle = document.createElement('span')
      prTitle.textContent = `#${gh.pr.number}: ${gh.pr.title}`
      const unlinkBtn = document.createElement('button')
      unlinkBtn.type = 'button'
      unlinkBtn.className = 'lt-btn lt-btn-sm'
      unlinkBtn.textContent = uiText('ghUnlink')
      unlinkBtn.addEventListener('click', async () => {
        const next = await requestApi()('gh.linkPr', { ...options.getLoc(), number: null })
        currentStatus = next
        options.onStatusUpdated?.(next)
        render()
      })
      curPr.append(prTitle, unlinkBtn)
      step3.append(curPr)
    }

    if (gh?.authed) {
      const prPickerRow = document.createElement('div')
      prPickerRow.className = 'lt-row-gap'
      const prSelect = document.createElement('select')
      prSelect.className = 'lt-select'
      prSelect.setAttribute('aria-label', uiText('ghLinkPr'))
      if (prList.length === 0) {
        const opt = document.createElement('option')
        opt.value = ''
        opt.textContent = uiText('collabGhLoadPrs')
        prSelect.append(opt)
      } else {
        for (const pr of prList) {
          const opt = document.createElement('option')
          opt.value = String(pr.number)
          opt.textContent = `#${pr.number} ${pr.title} (${pr.baseRefName})`
          prSelect.append(opt)
        }
      }

      const loadPrsBtn = document.createElement('button')
      loadPrsBtn.type = 'button'
      loadPrsBtn.className = 'lt-btn lt-btn-sm'
      loadPrsBtn.textContent = uiText('ghListPrs')
      loadPrsBtn.addEventListener('click', async () => {
        showMessage(uiText('collabGhLoadingPrs'), 'running')
        try {
          const res = await requestApi()('gh.listPrs', { ...options.getLoc(), state: 'open' })
          prList = res.prs
          render()
          showMessage(prList.length === 0 ? uiText('collabGhNoOpenPrs') : null)
        } catch (err) {
          showMessage(err instanceof Error ? err.message : String(err), 'failed')
        }
      })

      const linkBtn = document.createElement('button')
      linkBtn.type = 'button'
      linkBtn.className = 'lt-btn lt-btn-sm lt-primary-btn'
      linkBtn.textContent = uiText('ghLinkPr')
      linkBtn.disabled = prList.length === 0
      linkBtn.addEventListener('click', async () => {
        const num = Number(prSelect.value)
        if (!Number.isSafeInteger(num) || num <= 0) return
        const next = await requestApi()('gh.linkPr', { ...options.getLoc(), number: num })
        currentStatus = next
        options.onStatusUpdated?.(next)
        render()
      })
      prPickerRow.append(prSelect, loadPrsBtn, linkBtn)
      step3.append(prPickerRow)

      // Create draft review PR (supports whole-document mode)
      const createBox = document.createElement('div')
      createBox.className = 'lt-wizard-create-pr'
      const prTitleInput = document.createElement('input')
      prTitleInput.type = 'text'
      prTitleInput.className = 'lt-input'
      prTitleInput.placeholder = uiText('ghReviewPrTitlePlaceholder')
      prTitleInput.setAttribute('aria-label', uiText('ghCreateReviewPr'))
      prTitleInput.value = `Review: ${st.branch || 'draft'}`

      const wholeDocLabel = document.createElement('label')
      wholeDocLabel.className = 'lt-wizard-check'
      const wholeDocCheck = document.createElement('input')
      wholeDocCheck.type = 'checkbox'
      wholeDocLabel.append(wholeDocCheck, document.createTextNode(uiText('ghCreateWholeDocPr')))

      const createBtn = document.createElement('button')
      createBtn.type = 'button'
      createBtn.className = 'lt-btn lt-btn-sm'
      createBtn.textContent = uiText('ghCreateReviewPr')
      createBtn.addEventListener('click', async () => {
        const prTitleVal = prTitleInput.value.trim()
        if (!prTitleVal) return
        showMessage(uiText('collabGhCreatingPr'), 'running')
        try {
          const res = await requestApi()('gh.createPr', {
            ...options.getLoc(),
            title: prTitleVal,
            draft: true,
            mode: wholeDocCheck.checked ? 'whole-document' : 'changes'
          })
          if (!res.ok) {
            showMessage(res.message || uiText('collabGhCreatePrFailed'), 'failed')
          } else {
            showMessage(uiText('collabGhCreatedPr', { number: res.pr?.number ?? '' }), 'ready')
            await recheck()
          }
        } catch (err) {
          showMessage(err instanceof Error ? err.message : String(err), 'failed')
        }
      })

      createBox.append(prTitleInput, wholeDocLabel, createBtn)
      step3.append(createBox)
    }
    body.append(step3)

    // Step 4: Sharing (Shared recommended)
    const step4 = makeStep(4, uiText('collabSharingShared'), st.review.sharing === 'shared')
    const shareRow = document.createElement('div')
    shareRow.className = 'lt-row-gap'
    const attrCheckLabel = document.createElement('label')
    attrCheckLabel.className = 'lt-wizard-check'
    const attrCheck = document.createElement('input')
    attrCheck.type = 'checkbox'
    attrCheck.checked = true
    attrCheckLabel.append(attrCheck, document.createTextNode(uiText('collabGitattributesLabel')))

    const shareBtn = document.createElement('button')
    shareBtn.type = 'button'
    shareBtn.className = st.review.sharing === 'shared' ? 'lt-btn lt-btn-sm is-active' : 'lt-btn lt-btn-sm lt-primary-btn'
    shareBtn.setAttribute('aria-pressed', String(st.review.sharing === 'shared'))
    shareBtn.textContent = uiText('collabRecommended', { label: uiText('collabSharingShared') })
    shareBtn.addEventListener('click', async () => {
      await requestApi()('review.setSharing', {
        ...options.getLoc(),
        sharing: 'shared',
        gitattributes: attrCheck.checked
      })
      await recheck()
    })
    const privBtn = document.createElement('button')
    privBtn.type = 'button'
    privBtn.className = st.review.sharing === 'private' ? 'lt-btn lt-btn-sm is-active' : 'lt-btn lt-btn-sm'
    privBtn.setAttribute('aria-pressed', String(st.review.sharing === 'private'))
    privBtn.textContent = uiText('collabSharingPrivate')
    privBtn.addEventListener('click', async () => {
      await requestApi()('review.setSharing', { ...options.getLoc(), sharing: 'private' })
      await recheck()
    })
    shareRow.append(shareBtn, privBtn)
    step4.append(shareRow, attrCheckLabel)
    body.append(step4)
  }

  function render(): void {
    body.textContent = ''
    if (!currentStatus) return
    if (currentStatus.effective === 'overleaf' || currentStatus.capabilities.includes('overleaf-bridge')) {
      renderOverleafFlow(currentStatus)
    } else if (currentStatus.provider === 'github' || currentStatus.provider === 'ghe') {
      renderGithubFlow(currentStatus)
    } else {
      const info = document.createElement('div')
      info.className = 'lt-wizard-step'
      info.textContent = currentStatus.reason || uiText('collabPersonal')
      body.append(info)
    }
  }

  function open(status: CollabStatus): void {
    if (!backdrop.isConnected) {
      document.body.append(backdrop)
    }
    currentStatus = status
    openState = true
    backdrop.hidden = false
    showMessage(null)
    render()
  }

  function close(): void {
    if (!openState) return
    openState = false
    backdrop.hidden = true
    options.onClose?.()
  }

  backdrop.addEventListener('mousedown', (e) => {
    if (e.target === backdrop) close()
  })
  const onKeyDown = (e: KeyboardEvent) => {
    if (openState && e.key === 'Escape') {
      e.preventDefault()
      close()
    }
  }
  document.addEventListener('keydown', onKeyDown)

  return {
    open,
    update(status) {
      currentStatus = status
      if (openState) render()
    },
    close,
    isOpen: () => openState,
    destroy() {
      document.removeEventListener('keydown', onKeyDown)
      backdrop.remove()
    }
  }
}
