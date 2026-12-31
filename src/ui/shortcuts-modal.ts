// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Itamar Avitan and Lumen TeX contributors.

import { uiText } from '../i18n/index'
import { formatKeys, formatShortcut, SHORTCUT_GROUPS, SHORTCUTS, type ShortcutGroup } from '../shortcuts'
import { mountDialogFocusTrap } from './dialog-trap'
import { createIcon } from './icons'

export interface ShortcutsModalOptions {
  onClose?: () => void
}

export interface ShortcutsModalController {
  open(): void
  close(): void
  isOpen(): boolean
  refreshLocale?(): void
  destroy(): void
}

function groupTitle(group: ShortcutGroup): string {
  switch (group) {
    case 'Write':
      return uiText('shortcutsGroupWrite')
    case 'Edit':
      return uiText('shortcutsGroupEdit')
    case 'Review':
      return uiText('shortcutsGroupReview')
    case 'Build':
      return uiText('shortcutsGroupBuild')
    case 'Collaborate':
      return uiText('shortcutsGroupCollaborate')
    case 'Agents':
      return uiText('shortcutsGroupAgents')
  }
}

export function createShortcutsModal(options: ShortcutsModalOptions = {}): ShortcutsModalController {
  const backdrop = document.createElement('div')
  backdrop.className = 'lt-shortcuts-backdrop'
  backdrop.hidden = true

  const dialog = document.createElement('div')
  dialog.className = 'lt-shortcuts-dialog'
  dialog.setAttribute('role', 'dialog')
  dialog.setAttribute('aria-modal', 'true')
  dialog.setAttribute('aria-label', uiText('shortcutsSheetTitle'))

  const header = document.createElement('div')
  header.className = 'lt-drawer-header'
  const titleWrap = document.createElement('div')
  titleWrap.className = 'lt-shortcuts-title-wrap'
  const titleEl = document.createElement('span')
  titleEl.className = 'lt-drawer-title'
  const titleText = document.createTextNode(uiText('shortcutsSheetTitle'))
  titleEl.append(createIcon('keyboard'), titleText)
  const subEl = document.createElement('div')
  subEl.className = 'lt-muted lt-shortcuts-subtitle'
  subEl.textContent = uiText('shortcutsSheetSubtitle', { keys: formatShortcut('shortcuts-sheet') })
  titleWrap.append(titleEl, subEl)

  const spacer = document.createElement('span')
  spacer.className = 'lt-spacer'

  const closeBtn = document.createElement('button')
  closeBtn.type = 'button'
  closeBtn.className = 'lt-icon-btn'
  closeBtn.setAttribute('aria-label', uiText('closeNamed', { name: uiText('shortcutsSheetTitle') }))
  closeBtn.append(createIcon('close'))
  closeBtn.addEventListener('click', close)

  header.append(titleWrap, spacer, closeBtn)

  const body = document.createElement('div')
  body.className = 'lt-shortcuts-body'

  function renderGroups(): void {
    body.replaceChildren()
    for (const group of SHORTCUT_GROUPS) {
      const items = SHORTCUTS.filter((s) => s.group === group)
      const section = document.createElement('section')
      section.className = 'lt-shortcuts-group'

      const h = document.createElement('h3')
      h.className = 'lt-shortcuts-group-title'
      h.textContent = groupTitle(group)
      section.append(h)

      if (items.length === 0 && group === 'Collaborate') {
        const note = document.createElement('div')
        note.className = 'lt-muted lt-shortcuts-empty'
        note.textContent = `${uiText('collabOverleaf')} · ${uiText('collabGitHub')} (${uiText('paletteAriaLabel')})`
        section.append(note)
      } else {
        const list = document.createElement('div')
        list.className = 'lt-shortcuts-list'
        for (const item of items) {
          const row = document.createElement('div')
          row.className = 'lt-shortcuts-row'
          const label = document.createElement('span')
          label.className = 'lt-shortcuts-label'
          label.textContent = item.title
          const kbd = document.createElement('kbd')
          kbd.className = 'lt-kbd'
          kbd.textContent = formatKeys(item.binding)
          row.append(label, kbd)
          list.append(row)
        }
        section.append(list)
      }
      body.append(section)
    }
  }

  dialog.append(header, body)
  backdrop.append(dialog)

  let openState = false
  let focusTrap: ReturnType<typeof mountDialogFocusTrap> | null = null

  function open(): void {
    if (!backdrop.isConnected) document.body.append(backdrop)
    renderGroups()
    openState = true
    backdrop.hidden = false
    focusTrap?.destroy()
    focusTrap = mountDialogFocusTrap(dialog, {
      initialFocus: closeBtn,
      onClose: close
    })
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
    close,
    isOpen: () => openState,
    refreshLocale() {
      const title = uiText('shortcutsSheetTitle')
      dialog.setAttribute('aria-label', title)
      titleText.textContent = title
      subEl.textContent = uiText('shortcutsSheetSubtitle', { keys: formatShortcut('shortcuts-sheet') })
      closeBtn.setAttribute('aria-label', uiText('closeNamed', { name: title }))
      renderGroups()
    },
    destroy() {
      focusTrap?.destroy()
      focusTrap = null
      backdrop.remove()
    }
  }
}
