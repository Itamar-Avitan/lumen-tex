import { copyTextToClipboard } from '../clipboard'
import { uiText } from '../i18n/index'
import type { CollabStatus, GithubPrRef, Loc, ReviewSharing } from '../protocol'
import { mountDialogFocusTrap } from './dialog-trap'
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
  refreshLocale?(): void
  destroy(): void
}

const OVERLEAF_SETTINGS_URL = 'https://www.overleaf.com/user/settings'
const OVERLEAF_HEX24_RE = /^[0-9a-f]{24}$/i
const OVERLEAF_URL_RE = /^https:\/\/(?:www\.overleaf\.com\/project\/|git\.overleaf\.com\/)([0-9a-f]{24})(?:[/?#].*)?$/i

function isValidOverleafUrlOrId(raw: string): boolean {
  const trimmed = raw.trim()
  return OVERLEAF_HEX24_RE.test(trimmed) || OVERLEAF_URL_RE.test(trimmed)
}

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
  let focusTrap: ReturnType<typeof mountDialogFocusTrap> | null = null

  function showMessage(
    text: string | null,
    tone: 'idle' | 'running' | 'ready' | 'failed' = 'idle',
    onRetry?: () => void
  ): void {
    if (!text) {
      statusLine.hidden = true
      statusLine.replaceChildren()
      return
    }
    statusLine.hidden = false
    statusLine.className = `lt-inline-status is-${tone}`
    statusLine.replaceChildren(document.createTextNode(text))
    if (tone === 'failed' && onRetry) {
      const retryBtn = document.createElement('button')
      retryBtn.type = 'button'
      retryBtn.className = 'lt-btn lt-btn-sm lt-inline-retry-btn'
      retryBtn.textContent = uiText('collabOutboxRetry')
      retryBtn.addEventListener('click', () => onRetry())
      statusLine.append(' ', retryBtn)
    }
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
        if (copied) showMessage(uiText('copiedCommandToast'), 'ready')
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
      showMessage(err instanceof Error ? err.message : String(err), 'failed', () => void recheck())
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
    if (!st.isGitRepo || !ol?.projectId) {
      const remoteRow = document.createElement('div')
      remoteRow.className = 'lt-row-gap'
      const remoteInput = document.createElement('input')
      remoteInput.type = 'text'
      remoteInput.className = 'lt-input'
      remoteInput.placeholder = uiText('overleafUrlOrIdPlaceholder')
      remoteInput.setAttribute('aria-label', uiText('overleafUrlOrIdPlaceholder'))
      remoteInput.spellcheck = false

      const linkRemoteBtn = document.createElement('button')
      linkRemoteBtn.type = 'button'
      linkRemoteBtn.className = 'lt-btn lt-btn-sm lt-primary-btn lt-wizard-connect-btn'
      linkRemoteBtn.textContent = !st.isGitRepo
        ? uiText('collabInitAndConnectBtn')
        : uiText('overleafLinkRemoteBtn')

      let inlineTokenInput: HTMLInputElement | null = null
      let inlineSaveTokenBtn: HTMLButtonElement | null = null

      const submitRemote = async () => {
        const val = remoteInput.value.trim()
        if (!isValidOverleafUrlOrId(val)) {
          showMessage(uiText('overleafInvalidUrlOrId'), 'failed')
          remoteInput.focus()
          return
        }
        linkRemoteBtn.disabled = true
        remoteInput.disabled = true
        if (inlineTokenInput) inlineTokenInput.disabled = true
        if (inlineSaveTokenBtn) inlineSaveTokenBtn.disabled = true
        showMessage(uiText('collabCheckingStatus'), 'running')
        try {
          const pendingToken = inlineTokenInput?.value.trim() ?? ''
          const sec = secretsApi()
          if (pendingToken && sec && ol?.protection !== 'unavailable') {
            await sec.set('overleaf_git_token', pendingToken)
            if (inlineTokenInput) inlineTokenInput.value = ''
          }
          const res = await requestApi()('collab.addRemote', {
            ...options.getLoc(),
            name: 'overleaf',
            urlOrId: val,
            ...(!st.isGitRepo ? { initGit: true } : {})
          })
          if (!res.ok) {
            showMessage(res.message || uiText('collabVerifyFailed'), 'failed', () => void submitRemote())
          } else {
            currentStatus = res.status
            options.onStatusUpdated?.(res.status)
            showMessage(null)
            render()
          }
        } catch (err) {
          showMessage(err instanceof Error ? err.message : String(err), 'failed', () => void submitRemote())
        } finally {
          linkRemoteBtn.disabled = false
          remoteInput.disabled = false
          if (inlineTokenInput) inlineTokenInput.disabled = false
          if (inlineSaveTokenBtn) inlineSaveTokenBtn.disabled = false
        }
      }

      linkRemoteBtn.addEventListener('click', () => void submitRemote())
      remoteInput.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          e.preventDefault()
          void submitRemote()
        }
      })
      remoteRow.append(remoteInput, linkRemoteBtn)
      step1.append(remoteRow)

      if (ol?.protection !== 'unavailable') {
        const tokenBox = document.createElement('div')
        tokenBox.className = 'lt-wizard-token-box'
        const tokenLbl = document.createElement('label')
        tokenLbl.className = 'lt-field-label'
        tokenLbl.textContent = uiText('collabOverleafTokenLabel')

        const inlineTokenRow = document.createElement('div')
        inlineTokenRow.className = 'lt-wizard-token-row'
        const tokInput = document.createElement('input')
        tokInput.type = 'password'
        tokInput.className = 'lt-input lt-wizard-inline-token-input'
        tokInput.autocomplete = 'off'
        tokInput.placeholder = ol?.hasToken
          ? uiText('overleafTokenSavedPlaceholder')
          : uiText('collabOverleafTokenPlaceholder')
        tokInput.setAttribute('aria-label', uiText('collabOverleafTokenLabel'))

        const tokSaveBtn = document.createElement('button')
        tokSaveBtn.type = 'button'
        tokSaveBtn.className = 'lt-btn lt-btn-sm lt-wizard-inline-token-btn'
        tokSaveBtn.textContent = uiText('collabSaveTokenBtn')

        inlineTokenInput = tokInput
        inlineSaveTokenBtn = tokSaveBtn

        tokSaveBtn.addEventListener('click', async () => {
          const tok = tokInput.value.trim()
          const sec = secretsApi()
          if (!tok || !sec) return
          tokSaveBtn.disabled = true
          try {
            await sec.set('overleaf_git_token', tok)
            tokInput.value = ''
            tokInput.placeholder = uiText('overleafTokenSavedPlaceholder')
            showMessage(uiText('collabTokenVerified'), 'ready')
            if (currentStatus) {
              currentStatus = {
                ...currentStatus,
                overleaf: {
                  projectId: currentStatus.overleaf?.projectId ?? null,
                  remoteName: currentStatus.overleaf?.remoteName ?? null,
                  hasToken: true,
                  protection: currentStatus.overleaf?.protection ?? 'os-keyring'
                }
              }
              options.onStatusUpdated?.(currentStatus)
            }
          } catch (err) {
            showMessage(err instanceof Error ? err.message : String(err), 'failed')
          } finally {
            tokSaveBtn.disabled = false
          }
        })

        inlineTokenRow.append(tokInput, tokSaveBtn)
        tokenBox.append(tokenLbl, inlineTokenRow)
        step1.append(tokenBox)
      }
    }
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
    const runSaveToken = async () => {
      const val = tokenInput.value.trim()
      const sec = secretsApi()
      if (!val || !sec) return
      if (ol?.protection === 'unavailable') {
        showMessage(uiText('overleafSecretUnavailable'), 'failed')
        return
      }
      saveTokenBtn.disabled = true
      clearTokenBtn.disabled = true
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
        showMessage(err instanceof Error ? err.message : String(err), 'failed', () => void runSaveToken())
      } finally {
        saveTokenBtn.disabled = false
        clearTokenBtn.disabled = false
      }
    }
    saveTokenBtn.addEventListener('click', () => void runSaveToken())

    const clearTokenBtn = document.createElement('button')
    clearTokenBtn.type = 'button'
    clearTokenBtn.className = 'lt-btn lt-btn-sm'
    clearTokenBtn.textContent = uiText('overleafSaveClear')
    clearTokenBtn.hidden = !ol?.hasToken
    clearTokenBtn.addEventListener('click', async () => {
      clearTokenBtn.disabled = true
      saveTokenBtn.disabled = true
      try {
        await secretsApi()?.delete('overleaf_git_token')
        await recheck()
      } catch (err) {
        showMessage(err instanceof Error ? err.message : String(err), 'failed')
      } finally {
        clearTokenBtn.disabled = false
        saveTokenBtn.disabled = false
      }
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
      const runShare = async () => {
        b.disabled = true
        try {
          await requestApi()('review.setSharing', { ...options.getLoc(), sharing: mode })
          await recheck()
        } catch (err) {
          showMessage(err instanceof Error ? err.message : String(err), 'failed', () => void runShare())
        } finally {
          b.disabled = false
        }
      }
      b.addEventListener('click', () => void runShare())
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
      const runUnlink = async () => {
        unlinkBtn.disabled = true
        try {
          const next = await requestApi()('gh.linkPr', { ...options.getLoc(), number: null })
          currentStatus = next
          options.onStatusUpdated?.(next)
          render()
        } catch (err) {
          showMessage(err instanceof Error ? err.message : String(err), 'failed', () => void runUnlink())
        } finally {
          unlinkBtn.disabled = false
        }
      }
      unlinkBtn.addEventListener('click', () => void runUnlink())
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
      const runLoadPrs = async () => {
        loadPrsBtn.disabled = true
        showMessage(uiText('collabGhLoadingPrs'), 'running')
        try {
          const res = await requestApi()('gh.listPrs', { ...options.getLoc(), state: 'open' })
          prList = res.prs
          render()
          showMessage(prList.length === 0 ? uiText('collabGhNoOpenPrs') : null)
        } catch (err) {
          showMessage(err instanceof Error ? err.message : String(err), 'failed', () => void runLoadPrs())
        } finally {
          loadPrsBtn.disabled = false
        }
      }
      loadPrsBtn.addEventListener('click', () => void runLoadPrs())

      const linkBtn = document.createElement('button')
      linkBtn.type = 'button'
      linkBtn.className = 'lt-btn lt-btn-sm lt-primary-btn'
      linkBtn.textContent = uiText('ghLinkPr')
      linkBtn.disabled = prList.length === 0
      const runLinkPr = async () => {
        const num = Number(prSelect.value)
        if (!Number.isSafeInteger(num) || num <= 0) return
        linkBtn.disabled = true
        try {
          const next = await requestApi()('gh.linkPr', { ...options.getLoc(), number: num })
          currentStatus = next
          options.onStatusUpdated?.(next)
          render()
        } catch (err) {
          showMessage(err instanceof Error ? err.message : String(err), 'failed', () => void runLinkPr())
        } finally {
          linkBtn.disabled = prList.length === 0
        }
      }
      linkBtn.addEventListener('click', () => void runLinkPr())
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
      const runCreatePr = async () => {
        const prTitleVal = prTitleInput.value.trim()
        if (!prTitleVal) return
        createBtn.disabled = true
        showMessage(uiText('collabGhCreatingPr'), 'running')
        try {
          const res = await requestApi()('gh.createPr', {
            ...options.getLoc(),
            title: prTitleVal,
            draft: true,
            mode: wholeDocCheck.checked ? 'whole-document' : 'changes'
          })
          if (!res.ok) {
            showMessage(res.message || uiText('collabGhCreatePrFailed'), 'failed', () => void runCreatePr())
          } else {
            showMessage(uiText('collabGhCreatedPr', { number: res.pr?.number ?? '' }), 'ready')
            await recheck()
          }
        } catch (err) {
          showMessage(err instanceof Error ? err.message : String(err), 'failed', () => void runCreatePr())
        } finally {
          createBtn.disabled = false
        }
      }
      createBtn.addEventListener('click', () => void runCreatePr())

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
    const runShareShared = async () => {
      shareBtn.disabled = true
      privBtn.disabled = true
      try {
        await requestApi()('review.setSharing', {
          ...options.getLoc(),
          sharing: 'shared',
          gitattributes: attrCheck.checked
        })
        await recheck()
      } catch (err) {
        showMessage(err instanceof Error ? err.message : String(err), 'failed', () => void runShareShared())
      } finally {
        shareBtn.disabled = false
        privBtn.disabled = false
      }
    }
    shareBtn.addEventListener('click', () => void runShareShared())

    const privBtn = document.createElement('button')
    privBtn.type = 'button'
    privBtn.className = st.review.sharing === 'private' ? 'lt-btn lt-btn-sm is-active' : 'lt-btn lt-btn-sm'
    privBtn.setAttribute('aria-pressed', String(st.review.sharing === 'private'))
    privBtn.textContent = uiText('collabSharingPrivate')
    const runSharePrivate = async () => {
      shareBtn.disabled = true
      privBtn.disabled = true
      try {
        await requestApi()('review.setSharing', { ...options.getLoc(), sharing: 'private' })
        await recheck()
      } catch (err) {
        showMessage(err instanceof Error ? err.message : String(err), 'failed', () => void runSharePrivate())
      } finally {
        shareBtn.disabled = false
        privBtn.disabled = false
      }
    }
    privBtn.addEventListener('click', () => void runSharePrivate())
    shareRow.append(shareBtn, privBtn)
    step4.append(shareRow, attrCheckLabel)
    body.append(step4)
  }

  function render(): void {
    body.textContent = ''
    if (!currentStatus) return
    if (
      currentStatus.effective === 'overleaf' ||
      currentStatus.capabilities.includes('overleaf-bridge') ||
      !currentStatus.isGitRepo
    ) {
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
    focusTrap?.destroy()
    focusTrap = mountDialogFocusTrap(dialog, { onClose: close })
    requestAnimationFrame(() => focusTrap?.focusInitial())
  }

  function close(): void {
    if (!openState) return
    openState = false
    backdrop.hidden = true
    focusTrap?.destroy()
    focusTrap = null
    options.onClose?.()
  }

  backdrop.addEventListener('mousedown', (e) => {
    if (e.target === backdrop) close()
  })

  return {
    open,
    update(status) {
      currentStatus = status
      if (openState) render()
    },
    close,
    isOpen: () => openState,
    refreshLocale() {
      const wizardTitle = uiText('collabWizardTitle')
      dialog.setAttribute('aria-label', wizardTitle)
      title.textContent = wizardTitle
      closeBtn.setAttribute('aria-label', uiText('closeNamed', { name: wizardTitle }))
      closeBtn.title = uiText('closeLabel')
      if (openState && currentStatus) render()
    },
    destroy() {
      focusTrap?.destroy()
      focusTrap = null
      backdrop.remove()
    }
  }
}
