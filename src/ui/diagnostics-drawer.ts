// Collapsible Errors, Warnings & Preflight drawer for Lumen TeX:
// displays missing TeX requirements with copyable commands, errors -> warnings -> badboxes,
// clickable jump-to-source items, collapsible raw log tail,
// and a Preflight tab (Blockers | Anonymity Leaks | Warnings) with Blind/Camera-Ready toggle and Ignore actions.
import { uiText } from '../i18n/index'
import type { BuildStatus, Issue, PreflightItem, PreflightReport, Requirement } from '../protocol'
import { createIcon } from './icons'

export type DiagnosticsTab = 'issues' | 'preflight'

export interface DiagnosticsDrawerOptions {
  onJumpToIssue: (issue: Issue) => void
  onAskAgentForIssue?: (issue: Issue) => void
  onClose?: () => void
  onRecompile?: () => void
  onRunPreflight?: (blind: boolean) => Promise<void> | void
  onToggleBlindMode?: (blind: boolean) => void
  onJumpToPreflightItem?: (item: PreflightItem) => void
  onIgnorePreflightItem?: (id: string) => void
  onUnignorePreflightItem?: (id: string) => void
}

export interface DiagnosticsDrawerController {
  element: HTMLElement
  setOpen(open: boolean): void
  isOpen(): boolean
  setTab(tab: DiagnosticsTab): void
  setBlindMode(blind: boolean): void
  setPreflightReport(report: PreflightReport | null, ignoredIds?: ReadonlySet<string>): void
  update(data: {
    status?: BuildStatus
    issues: Issue[]
    requirements?: Requirement[]
    logTail?: string
    durationMs?: number
  }): void
  destroy(): void
}

const COMMAND_LINE =
  /^(sudo|rpm-ostree|dnf|apt|apt-file|pacman|zypper|emerge|e-file|apk|xbps-install|eopkg|nix-env|brew|port|winget|choco|scoop|tlmgr|miktex|mpm|py|python3?|pip3?|wget|curl|fc-list|fc-cache)\b/

function copyText(text: string): boolean {
  const area = document.createElement('textarea')
  area.value = text
  area.style.position = 'fixed'
  area.style.opacity = '0'
  document.body.append(area)
  area.select()
  let ok = false
  try {
    ok = document.execCommand('copy')
  } catch {
    ok = false
  }
  area.remove()
  return ok
}

export function createDiagnosticsDrawer(options: DiagnosticsDrawerOptions): DiagnosticsDrawerController {
  const root = document.createElement('section')
  root.className = 'lt-drawer lt-diagnostics-drawer'
  root.setAttribute('aria-label', uiText('diagnosticsAriaLabel'))
  root.hidden = true

  const header = document.createElement('div')
  header.className = 'lt-drawer-header'
  const title = document.createElement('span')
  title.className = 'lt-drawer-title'
  title.textContent = uiText('errorsAndWarnings')
  const summary = document.createElement('span')
  summary.className = 'lt-muted lt-drawer-summary'

  const tabBar = document.createElement('div')
  tabBar.className = 'lt-segmented lt-diag-tabs'
  tabBar.setAttribute('role', 'tablist')

  const issuesTabBtn = document.createElement('button')
  issuesTabBtn.type = 'button'
  issuesTabBtn.className = 'lt-seg-btn is-active'
  issuesTabBtn.setAttribute('role', 'tab')
  issuesTabBtn.setAttribute('aria-selected', 'true')
  issuesTabBtn.textContent = uiText('buildIssuesTab')

  const preflightTabBtn = document.createElement('button')
  preflightTabBtn.type = 'button'
  preflightTabBtn.className = 'lt-seg-btn'
  preflightTabBtn.setAttribute('role', 'tab')
  preflightTabBtn.setAttribute('aria-selected', 'false')
  preflightTabBtn.append(createIcon('preflight'), document.createTextNode(uiText('preflightTab')))

  tabBar.append(issuesTabBtn, preflightTabBtn)

  const spacer = document.createElement('span')
  spacer.className = 'lt-spacer'
  const closeBtn = document.createElement('button')
  closeBtn.type = 'button'
  closeBtn.className = 'lt-icon-btn'
  closeBtn.title = uiText('closeDrawer')
  closeBtn.setAttribute('aria-label', uiText('closeErrorsAndWarnings'))
  closeBtn.append(createIcon('close'))
  closeBtn.addEventListener('click', () => {
    setOpen(false)
    options.onClose?.()
  })
  header.append(title, tabBar, summary, spacer, closeBtn)

  const body = document.createElement('div')
  body.className = 'lt-diagnostics-body'

  // ---- Issues Pane
  const issuesPane = document.createElement('div')
  issuesPane.className = 'lt-diag-issues-pane'

  const reqBox = document.createElement('div')
  reqBox.className = 'lt-requirements'
  reqBox.setAttribute('role', 'alert')
  reqBox.hidden = true

  const listBox = document.createElement('div')
  listBox.className = 'lt-issues-list'

  const logBox = document.createElement('div')
  logBox.className = 'lt-log-tail'

  issuesPane.append(reqBox, listBox, logBox)

  // ---- Preflight Pane
  const preflightPane = document.createElement('div')
  preflightPane.className = 'lt-diag-preflight-pane'
  preflightPane.hidden = true

  const preflightToolbar = document.createElement('div')
  preflightToolbar.className = 'lt-preflight-toolbar lt-row-between'

  const modeGroup = document.createElement('div')
  modeGroup.className = 'lt-segmented'
  modeGroup.setAttribute('role', 'radiogroup')
  modeGroup.setAttribute('aria-label', uiText('submissionModeAria'))

  const blindBtn = document.createElement('button')
  blindBtn.type = 'button'
  blindBtn.className = 'lt-seg-btn is-active'
  blindBtn.setAttribute('role', 'radio')
  blindBtn.setAttribute('aria-checked', 'true')
  blindBtn.textContent = uiText('preflightBlindMode')

  const cameraBtn = document.createElement('button')
  cameraBtn.type = 'button'
  cameraBtn.className = 'lt-seg-btn'
  cameraBtn.setAttribute('role', 'radio')
  cameraBtn.setAttribute('aria-checked', 'false')
  cameraBtn.textContent = uiText('preflightCameraReady')

  modeGroup.append(blindBtn, cameraBtn)

  const preflightRight = document.createElement('div')
  preflightRight.className = 'lt-row-gap'

  const showIgnoredLabel = document.createElement('label')
  showIgnoredLabel.className = 'lt-checkbox-label lt-muted'
  const showIgnoredCb = document.createElement('input')
  showIgnoredCb.type = 'checkbox'
  showIgnoredLabel.append(showIgnoredCb, document.createTextNode(uiText('showIgnored')))

  const runPreflightBtn = document.createElement('button')
  runPreflightBtn.type = 'button'
  runPreflightBtn.className = 'lt-btn lt-btn-sm lt-primary-btn'
  runPreflightBtn.append(createIcon('preflight'), document.createTextNode(uiText('preflightRun')))

  preflightRight.append(showIgnoredLabel, runPreflightBtn)
  preflightToolbar.append(modeGroup, preflightRight)

  const preflightStatus = document.createElement('div')
  preflightStatus.className = 'lt-preflight-status lt-muted'
  preflightStatus.textContent = uiText('preflightEmptyPrompt')

  const preflightGroups = document.createElement('div')
  preflightGroups.className = 'lt-preflight-groups'

  preflightPane.append(preflightToolbar, preflightStatus, preflightGroups)

  body.append(issuesPane, preflightPane)
  root.append(header, body)

  let open = false
  let currentTab: DiagnosticsTab = 'issues'
  let blindMode = true
  let currentReport: PreflightReport | null = null
  let ignoredSet: Set<string> = new Set()
  let lastIssuesSummary = uiText('noIssues')
  let lastPreflightSummary = ''

  function updateHeaderSummary() {
    summary.textContent = currentTab === 'issues' ? lastIssuesSummary : lastPreflightSummary
  }

  function setOpen(next: boolean) {
    open = next
    root.hidden = !next
  }

  function setTab(tab: DiagnosticsTab) {
    currentTab = tab
    issuesTabBtn.classList.toggle('is-active', tab === 'issues')
    preflightTabBtn.classList.toggle('is-active', tab === 'preflight')
    issuesTabBtn.setAttribute('aria-selected', String(tab === 'issues'))
    preflightTabBtn.setAttribute('aria-selected', String(tab === 'preflight'))
    issuesPane.hidden = tab !== 'issues'
    preflightPane.hidden = tab !== 'preflight'
    title.textContent = tab === 'issues' ? uiText('errorsAndWarnings') : uiText('preflightTab')
    updateHeaderSummary()
  }

  function setBlindMode(blind: boolean) {
    blindMode = blind
    blindBtn.classList.toggle('is-active', blind)
    cameraBtn.classList.toggle('is-active', !blind)
    blindBtn.setAttribute('aria-checked', String(blind))
    cameraBtn.setAttribute('aria-checked', String(!blind))
  }

  issuesTabBtn.addEventListener('click', () => setTab('issues'))
  preflightTabBtn.addEventListener('click', () => setTab('preflight'))
  blindBtn.addEventListener('click', () => {
    setBlindMode(true)
    options.onToggleBlindMode?.(true)
  })
  cameraBtn.addEventListener('click', () => {
    setBlindMode(false)
    options.onToggleBlindMode?.(false)
  })
  runPreflightBtn.addEventListener('click', () => {
    void options.onRunPreflight?.(blindMode)
  })
  showIgnoredCb.addEventListener('change', () => renderPreflight())

  function jumpToPreflightItem(item: PreflightItem) {
    if (options.onJumpToPreflightItem) {
      options.onJumpToPreflightItem(item)
      return
    }
    if (item.file || item.line !== null) {
      options.onJumpToIssue({
        severity: item.category === 'blocker' ? 'error' : 'warning',
        file: item.file,
        line: item.line,
        message: item.message
      })
    }
  }

  function renderPreflight() {
    preflightGroups.replaceChildren()
    if (!currentReport) {
      preflightStatus.textContent = uiText('preflightEmptyPrompt')
      lastPreflightSummary = ''
      updateHeaderSummary()
      return
    }

    const showIgnored = showIgnoredCb.checked
    const filterItems = (items: PreflightItem[]) =>
      showIgnored ? items : items.filter((it) => !ignoredSet.has(it.id))

    const blockers = filterItems(currentReport.blockers)
    const anonymity = filterItems(currentReport.anonymity)
    const warnings = filterItems(currentReport.warnings)

    const activeBlockers = currentReport.blockers.filter((it) => !ignoredSet.has(it.id)).length
    const activeAnon = currentReport.anonymity.filter((it) => !ignoredSet.has(it.id)).length
    const activeWarn = currentReport.warnings.filter((it) => !ignoredSet.has(it.id)).length

    if (activeBlockers === 0 && activeAnon === 0 && activeWarn === 0) {
      preflightStatus.textContent = uiText('preflightAllClear')
      lastPreflightSummary = uiText('preflightAllClear')
    } else {
      const pfText = uiText('preflightSummary', {
        venue: currentReport.venue ?? (currentReport.mode === 'blind' ? uiText('preflightBlindMode') : uiText('preflightCameraReady')),
        blockers: activeBlockers,
        anonymity: activeAnon,
        warnings: activeWarn
      })
      preflightStatus.textContent = pfText
      lastPreflightSummary = pfText
    }
    updateHeaderSummary()

    const sections: Array<{
      key: 'blocker' | 'anonymity' | 'warning'
      label: string
      items: PreflightItem[]
      sevClass: string
    }> = [
      { key: 'blocker', label: uiText('preflightBlockers'), items: blockers, sevClass: 'error' },
      { key: 'anonymity', label: uiText('preflightAnonymity'), items: anonymity, sevClass: 'anonymity' },
      { key: 'warning', label: uiText('preflightWarnings'), items: warnings, sevClass: 'warning' }
    ]

    for (const sec of sections) {
      if (sec.items.length === 0) continue
      const group = document.createElement('div')
      group.className = `lt-preflight-group lt-preflight-group-${sec.key}`

      const groupHead = document.createElement('div')
      groupHead.className = 'lt-preflight-group-head'
      groupHead.textContent = `${sec.label} (${sec.items.length})`
      group.append(groupHead)

      for (const item of sec.items) {
        const isIgnored = ignoredSet.has(item.id)
        const rowWrap = document.createElement('div')
        rowWrap.className = `lt-preflight-row lt-issue lt-issue-${sec.sevClass}${isIgnored ? ' is-ignored' : ''}`

        const jumpBtn = document.createElement('button')
        jumpBtn.type = 'button'
        jumpBtn.className = 'lt-preflight-jump'
        const canJump = Boolean(item.file || item.line !== null)
        if (canJump) {
          jumpBtn.classList.add('is-clickable')
          jumpBtn.title = `Jump to ${item.file ?? 'source'}${item.line ? `:${item.line}` : ''}`
          jumpBtn.addEventListener('click', () => jumpToPreflightItem(item))
        }

        const dot = document.createElement('span')
        dot.className = 'lt-issue-dot'

        const content = document.createElement('div')
        content.className = 'lt-issue-content'

        const where = document.createElement('div')
        where.className = 'lt-issue-where'
        const locStr = [item.file, item.line ? `line ${item.line}` : null].filter(Boolean).join(', ')
        where.textContent = locStr ? `${locStr} · ${item.rule}` : item.rule

        const msg = document.createElement('div')
        msg.className = 'lt-issue-message'
        msg.textContent = item.message

        content.append(where, msg)
        if (item.snippet) {
          const snip = document.createElement('code')
          snip.className = 'lt-preflight-snippet'
          snip.textContent = item.snippet
          content.append(snip)
        }

        jumpBtn.append(dot, content)
        rowWrap.append(jumpBtn)

        const ignoreBtn = document.createElement('button')
        ignoreBtn.type = 'button'
        ignoreBtn.className = 'lt-btn lt-btn-sm lt-preflight-ignore-btn'
        ignoreBtn.textContent = isIgnored ? uiText('preflightUnignore') : uiText('preflightIgnore')
        ignoreBtn.addEventListener('click', (e) => {
          e.stopPropagation()
          if (isIgnored) {
            ignoredSet.delete(item.id)
            options.onUnignorePreflightItem?.(item.id)
          } else {
            ignoredSet.add(item.id)
            options.onIgnorePreflightItem?.(item.id)
          }
          renderPreflight()
        })
        rowWrap.append(ignoreBtn)
        group.append(rowWrap)
      }

      preflightGroups.append(group)
    }
  }

  function renderRequirements(requirements: Requirement[]) {
    reqBox.replaceChildren()
    reqBox.hidden = requirements.length === 0
    for (const req of requirements) {
      const item = document.createElement('div')
      item.className = 'lt-requirement'

      const reqTitle = document.createElement('div')
      reqTitle.className = 'lt-requirement-title'
      reqTitle.textContent = req.title

      const detail = document.createElement('div')
      detail.className = 'lt-requirement-detail'
      detail.textContent = req.detail

      item.append(reqTitle, detail)

      for (const line of req.install) {
        const row = document.createElement('div')
        row.className = 'lt-requirement-cmd'
        const code = document.createElement('code')
        code.textContent = line
        row.append(code)

        const cmd = line.replace(/^or:?\s+/, '').replace(/\s+#.*$/, '')
        if (COMMAND_LINE.test(cmd)) {
          const copyBtn = document.createElement('button')
          copyBtn.type = 'button'
          copyBtn.className = 'lt-btn lt-btn-sm'
          copyBtn.append(createIcon('copy'), document.createTextNode('Copy'))
          copyBtn.addEventListener('click', () => {
            const ok = copyText(cmd)
            copyBtn.textContent = ok ? 'Copied' : 'Failed'
            setTimeout(() => {
              copyBtn.replaceChildren(createIcon('copy'), document.createTextNode('Copy'))
            }, 1500)
          })
          row.append(copyBtn)
        }
        item.append(row)
      }

      if (req.install.length > 0 && req.system) {
        const hint = document.createElement('div')
        hint.className = 'lt-muted lt-requirement-hint'
        hint.textContent = `For ${req.system}. After installing, click Recompile.`
        item.append(hint)
      }
      reqBox.append(item)
    }
  }

  return {
    element: root,

    setOpen,

    isOpen() {
      return open
    },

    setTab,

    setBlindMode,

    setPreflightReport(report, ignoredIds) {
      currentReport = report
      if (ignoredIds) ignoredSet = new Set(ignoredIds)
      if (report) setBlindMode(report.mode === 'blind')
      renderPreflight()
    },

    update({ issues, requirements = [], logTail = '' }) {
      renderRequirements(requirements)

      const order: Record<Issue['severity'], number> = { error: 0, warning: 1, badbox: 2 }
      const sorted = [...issues].sort((a, b) => order[a.severity] - order[b.severity])
      const errCount = sorted.filter((i) => i.severity === 'error').length
      const warnCount = sorted.filter((i) => i.severity === 'warning').length
      const badboxCount = sorted.filter((i) => i.severity === 'badbox').length

      const parts: string[] = []
      if (errCount) parts.push(`${errCount} error${errCount === 1 ? '' : 's'}`)
      if (warnCount) parts.push(`${warnCount} warning${warnCount === 1 ? '' : 's'}`)
      if (badboxCount) parts.push(`${badboxCount} overfull/underfull`)
      lastIssuesSummary = parts.length ? parts.join(' · ') : uiText('noIssues')
      updateHeaderSummary()

      listBox.replaceChildren()
      const displayIssues = sorted.filter((i) => !i.requirement)
      if (displayIssues.length === 0 && requirements.length === 0) {
        const empty = document.createElement('div')
        empty.className = 'lt-muted lt-empty-note'
        empty.textContent = uiText('cleanBuildMessage')
        listBox.append(empty)
      } else {
        for (const issue of displayIssues) {
          const rowWrap = document.createElement('div')
          rowWrap.className = `lt-issue lt-issue-${issue.severity}`

          const jumpBtn = document.createElement('button')
          jumpBtn.type = 'button'
          jumpBtn.className = 'lt-issue-jump'
          const canJump = Boolean(issue.line || issue.file)
          if (canJump) {
            rowWrap.classList.add('is-clickable')
            jumpBtn.classList.add('is-clickable')
            jumpBtn.title = `Jump to ${issue.file ?? 'source'}${issue.line ? `:${issue.line}` : ''}`
          }

          const dot = document.createElement('span')
          dot.className = 'lt-issue-dot'

          const content = document.createElement('div')
          content.className = 'lt-issue-content'

          const where = document.createElement('div')
          where.className = 'lt-issue-where'
          where.textContent =
            [issue.file, issue.line ? `line ${issue.line}` : null].filter(Boolean).join(', ') ||
            issue.severity.toUpperCase()

          const msg = document.createElement('div')
          msg.className = 'lt-issue-message'
          msg.textContent = issue.message

          content.append(where, msg)
          jumpBtn.append(dot, content)
          if (canJump) {
            jumpBtn.addEventListener('click', () => options.onJumpToIssue(issue))
          }
          rowWrap.append(jumpBtn)

          if (options.onAskAgentForIssue && (issue.severity === 'error' || issue.severity === 'warning')) {
            const askBtn = document.createElement('button')
            askBtn.type = 'button'
            askBtn.className = 'lt-btn lt-btn-sm lt-issue-ask-btn'
            askBtn.append(createIcon('agent'), document.createTextNode(uiText('askAgentToFix')))
            askBtn.addEventListener('click', (e) => {
              e.stopPropagation()
              options.onAskAgentForIssue?.(issue)
            })
            rowWrap.append(askBtn)
          }

          listBox.append(rowWrap)
        }
      }

      logBox.replaceChildren()
      if (logTail) {
        const details = document.createElement('details')
        const detSummary = document.createElement('summary')
        detSummary.textContent = uiText('rawLatexLogTail')
        const pre = document.createElement('pre')
        pre.textContent = logTail
        details.append(detSummary, pre)
        logBox.append(details)
      }
    },

    destroy() {
      root.remove()
    }
  }
}
