// New Document from Template picker modal for Lumen TeX.
import { uiText } from '../i18n/index'
import { mountDialogFocusTrap } from './dialog-trap'
import { createIcon } from './icons'

export type TemplateId = 'article' | 'beamer' | 'conference' | 'ieee' | 'letter' | 'multi-file-paper'

export interface TemplateCatalogItem {
  id: TemplateId
  title: string
  description: string
  defaultFilename: string
  templatePath: string
  isMultiFile?: boolean
}

export const BUILTIN_TEMPLATES: readonly TemplateCatalogItem[] = [
  {
    id: 'article',
    title: 'LaTeX Article',
    description: 'Clean article starter with amsmath, booktabs, and inline bibliography.',
    defaultFilename: 'article.tex',
    templatePath: 'templates/article.tex'
  },
  {
    id: 'beamer',
    title: 'Beamer Presentation',
    description: 'Slide deck with title slide, content frames, and \\note{...} speaker notes.',
    defaultFilename: 'slides.tex',
    templatePath: 'templates/beamer.tex'
  },
  {
    id: 'conference',
    title: 'Conference Paper (2-col)',
    description: 'Self-contained 2-column conference paper with 8-page venue budget.',
    defaultFilename: 'paper.tex',
    templatePath: 'templates/conference.tex'
  },
  {
    id: 'ieee',
    title: 'IEEE Conference Paper',
    description: 'IEEEtran conference starter with amsmath, booktabs, and bibliography.',
    defaultFilename: 'ieee-paper.tex',
    templatePath: 'templates/ieee.tex'
  },
  {
    id: 'letter',
    title: 'Academic / Rebuttal Letter',
    description: 'Formal academic cover or rebuttal letter skeleton.',
    defaultFilename: 'letter.tex',
    templatePath: 'templates/letter.tex'
  },
  {
    id: 'multi-file-paper',
    title: 'Multi-File Paper Project',
    description: 'Full project scaffold with main.tex, sections/intro.tex, and references.bib.',
    defaultFilename: 'main.tex',
    templatePath: 'templates/multi-file-paper',
    isMultiFile: true
  }
]

const TEMPLATE_I18N_KEYS: Record<TemplateId, { title: Parameters<typeof uiText>[0]; desc: Parameters<typeof uiText>[0] }> = {
  article: { title: 'templateArticleTitle', desc: 'templateArticleDesc' },
  beamer: { title: 'templateBeamerTitle', desc: 'templateBeamerDesc' },
  conference: { title: 'templateConferenceTitle', desc: 'templateConferenceDesc' },
  ieee: { title: 'templateIeeeTitle', desc: 'templateIeeeDesc' },
  letter: { title: 'templateLetterTitle', desc: 'templateLetterDesc' },
  'multi-file-paper': { title: 'templateMultiFileTitle', desc: 'templateMultiFileDesc' }
}

function getTemplateLabel(tpl: TemplateCatalogItem, usesBuiltinI18n: boolean): { title: string; description: string } {
  if (!usesBuiltinI18n) return { title: tpl.title, description: tpl.description }
  const keys = TEMPLATE_I18N_KEYS[tpl.id]
  if (!keys) return { title: tpl.title, description: tpl.description }
  return { title: uiText(keys.title), description: uiText(keys.desc) }
}

export interface TemplateModalOptions {
  templates?: readonly TemplateCatalogItem[]
  onCreateFile: (template: TemplateCatalogItem, filePath: string) => Promise<void> | void
  onCreateProjectScaffold?: (baseDir: string) => Promise<void> | void
  onInsertIntoBuffer?: (template: TemplateCatalogItem) => Promise<void> | void
  onClose?: () => void
}

export interface TemplateModalController {
  open(opts?: { canInsertIntoBuffer?: boolean }): void
  close(): void
  isOpen(): boolean
  refreshLocale(): void
  destroy(): void
}

export function createTemplateModal(options: TemplateModalOptions): TemplateModalController {
  const usesBuiltinI18n = !options.templates
  const templates = options.templates ?? BUILTIN_TEMPLATES

  const backdrop = document.createElement('div')
  backdrop.className = 'lt-wizard-backdrop lt-modal-backdrop'
  backdrop.hidden = true

  const dialog = document.createElement('div')
  dialog.className = 'lt-wizard-dialog lt-template-dialog'
  dialog.setAttribute('role', 'dialog')
  dialog.setAttribute('aria-modal', 'true')
  dialog.setAttribute('aria-label', uiText('templatePickerTitle'))

  const header = document.createElement('div')
  header.className = 'lt-drawer-header'
  const titleEl = document.createElement('span')
  titleEl.className = 'lt-drawer-title'
  const titleText = document.createTextNode(uiText('templatePickerTitle'))
  titleEl.append(createIcon('template'), titleText)
  const spacer = document.createElement('span')
  spacer.className = 'lt-spacer'
  const closeBtn = document.createElement('button')
  closeBtn.type = 'button'
  closeBtn.className = 'lt-icon-btn'
  closeBtn.setAttribute('aria-label', uiText('closeNamed', { name: uiText('templatePickerTitle') }))
  closeBtn.title = uiText('closeLabel')
  closeBtn.append(createIcon('close'))
  header.append(titleEl, spacer, closeBtn)

  const body = document.createElement('div')
  body.className = 'lt-wizard-body lt-template-body'

  const grid = document.createElement('div')
  grid.className = 'lt-template-grid'
  grid.setAttribute('role', 'radiogroup')
  grid.setAttribute('aria-label', uiText('templatePickerTitle'))

  const pathField = document.createElement('label')
  pathField.className = 'lt-field-label lt-template-path-field'
  const pathLabelText = document.createTextNode(uiText('templateFileNameLabel'))
  const pathInput = document.createElement('input')
  pathInput.type = 'text'
  pathInput.className = 'lt-input'
  pathInput.spellcheck = false
  pathField.append(pathLabelText, pathInput)

  const statusLine = document.createElement('div')
  statusLine.className = 'lt-inline-status'
  statusLine.hidden = true

  body.append(grid, pathField, statusLine)

  const footer = document.createElement('div')
  footer.className = 'lt-merge-footer'
  const cancelBtn = document.createElement('button')
  cancelBtn.type = 'button'
  cancelBtn.className = 'lt-btn lt-btn-sm'
  cancelBtn.textContent = uiText('cancel')

  const insertBtn = document.createElement('button')
  insertBtn.type = 'button'
  insertBtn.className = 'lt-btn lt-btn-sm'
  insertBtn.textContent = uiText('templateInsertCurrentBtn')
  insertBtn.hidden = !options.onInsertIntoBuffer

  const createBtn = document.createElement('button')
  createBtn.type = 'button'
  createBtn.className = 'lt-btn lt-btn-sm lt-primary-btn'
  createBtn.textContent = uiText('templateCreateFileBtn')

  footer.append(cancelBtn, insertBtn, createBtn)
  dialog.append(header, body, footer)
  backdrop.append(dialog)

  let openState = false
  let busy = false
  let canInsertBuffer = false
  let selectedId: TemplateId = templates[0]?.id ?? 'article'
  let pathManuallyEdited = false
  let focusTrap: ReturnType<typeof mountDialogFocusTrap> | null = null

  interface CardRef {
    tpl: TemplateCatalogItem
    card: HTMLButtonElement
    nameEl: HTMLDivElement
    descEl: HTMLDivElement
  }
  const cardRefs: CardRef[] = []

  function selectedTemplate(): TemplateCatalogItem {
    const found = templates.find((t) => t.id === selectedId) ?? templates[0]
    if (!found) return found
    const lbl = getTemplateLabel(found, usesBuiltinI18n)
    return { ...found, title: lbl.title, description: lbl.description }
  }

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

  function syncSelectionUi(): void {
    let activeIsMultiFile = false
    for (const ref of cardRefs) {
      const active = ref.tpl.id === selectedId
      if (active) activeIsMultiFile = Boolean(ref.tpl.isMultiFile)
      ref.card.classList.toggle('is-selected', active)
      ref.card.setAttribute('aria-checked', String(active))
      ref.card.tabIndex = active ? 0 : -1
    }
    insertBtn.hidden = !options.onInsertIntoBuffer || !canInsertBuffer || activeIsMultiFile
  }

  function selectTemplate(id: TemplateId, moveFocus: boolean): void {
    const targetIdx = cardRefs.findIndex((r) => r.tpl.id === id)
    if (targetIdx < 0) return
    const ref = cardRefs[targetIdx]
    selectedId = ref.tpl.id
    if (!pathManuallyEdited) pathInput.value = ref.tpl.defaultFilename
    syncSelectionUi()
    if (moveFocus) {
      ref.card.focus({ preventScroll: true })
    }
  }

  function buildCards(): void {
    grid.replaceChildren()
    cardRefs.length = 0
    for (const tpl of templates) {
      const card = document.createElement('button')
      card.type = 'button'
      card.className = 'lt-template-card'
      card.setAttribute('role', 'radio')
      card.dataset.templateId = tpl.id

      const lbl = getTemplateLabel(tpl, usesBuiltinI18n)
      const nameEl = document.createElement('div')
      nameEl.className = 'lt-template-card-title'
      nameEl.textContent = lbl.title
      const descEl = document.createElement('div')
      descEl.className = 'lt-template-card-desc lt-muted'
      descEl.textContent = lbl.description
      card.append(nameEl, descEl)

      card.addEventListener('click', () => {
        selectTemplate(tpl.id, false)
      })
      grid.append(card)
      cardRefs.push({ tpl, card, nameEl, descEl })
    }
    syncSelectionUi()
  }

  buildCards()

  grid.addEventListener('keydown', (e) => {
    if (cardRefs.length === 0) return
    const curIdx = Math.max(
      0,
      cardRefs.findIndex((r) => r.tpl.id === selectedId)
    )
    let nextIdx = -1
    if (e.key === 'ArrowRight' || e.key === 'ArrowDown') {
      nextIdx = (curIdx + 1) % cardRefs.length
    } else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') {
      nextIdx = (curIdx - 1 + cardRefs.length) % cardRefs.length
    } else if (e.key === 'Home') {
      nextIdx = 0
    } else if (e.key === 'End') {
      nextIdx = cardRefs.length - 1
    }
    if (nextIdx >= 0) {
      e.preventDefault()
      selectTemplate(cardRefs[nextIdx].tpl.id, true)
    }
  })

  pathInput.addEventListener('input', () => {
    pathManuallyEdited = true
  })

  function refreshLocale(): void {
    const pickerTitle = uiText('templatePickerTitle')
    dialog.setAttribute('aria-label', pickerTitle)
    titleText.textContent = pickerTitle
    closeBtn.setAttribute('aria-label', uiText('closeNamed', { name: pickerTitle }))
    closeBtn.title = uiText('closeLabel')
    grid.setAttribute('aria-label', pickerTitle)
    pathLabelText.textContent = uiText('templateFileNameLabel')
    cancelBtn.textContent = uiText('cancel')
    insertBtn.textContent = uiText('templateInsertCurrentBtn')
    createBtn.textContent = uiText('templateCreateFileBtn')
    for (const ref of cardRefs) {
      const lbl = getTemplateLabel(ref.tpl, usesBuiltinI18n)
      ref.nameEl.textContent = lbl.title
      ref.descEl.textContent = lbl.description
    }
  }

  function close(): void {
    if (!openState || busy) return
    openState = false
    backdrop.hidden = true
    focusTrap?.destroy()
    focusTrap = null
    options.onClose?.()
  }

  async function runAction(kind: 'create' | 'insert'): Promise<void> {
    if (busy) return
    const tpl = selectedTemplate()
    if (!tpl) return
    const filePath = pathInput.value.trim() || tpl.defaultFilename
    busy = true
    createBtn.disabled = true
    insertBtn.disabled = true
    cancelBtn.disabled = true
    setStatus(null)
    try {
      if (kind === 'create') {
        if (tpl.isMultiFile && options.onCreateProjectScaffold) {
          const clean = filePath.replace(/\\/g, '/').replace(/^\/+/, '').replace(/\/+$/, '')
          const baseDir =
            clean === tpl.defaultFilename || clean === ''
              ? ''
              : clean.toLowerCase().endsWith('/main.tex')
                ? clean.slice(0, -'/main.tex'.length)
                : clean.endsWith('.tex')
                  ? clean.includes('/')
                    ? clean.slice(0, clean.lastIndexOf('/'))
                    : ''
                  : clean
          await options.onCreateProjectScaffold(baseDir)
        } else {
          await options.onCreateFile(tpl, filePath)
        }
      } else if (options.onInsertIntoBuffer) {
        await options.onInsertIntoBuffer(tpl)
      }
      busy = false
      close()
    } catch (err) {
      setStatus(err instanceof Error ? err.message : String(err), 'failed')
    } finally {
      busy = false
      createBtn.disabled = false
      insertBtn.disabled = false
      cancelBtn.disabled = false
    }
  }

  closeBtn.addEventListener('click', close)
  cancelBtn.addEventListener('click', close)
  createBtn.addEventListener('click', () => void runAction('create'))
  insertBtn.addEventListener('click', () => void runAction('insert'))
  pathInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault()
      void runAction('create')
    }
  })
  backdrop.addEventListener('mousedown', (e) => {
    if (e.target === backdrop) close()
  })

  function open(opts: { canInsertIntoBuffer?: boolean } = {}): void {
    if (!backdrop.isConnected) document.body.append(backdrop)
    openState = true
    busy = false
    canInsertBuffer = opts.canInsertIntoBuffer !== false
    pathManuallyEdited = false
    selectedId = templates[0]?.id ?? 'article'
    pathInput.value = selectedTemplate()?.defaultFilename ?? 'article.tex'
    setStatus(null)
    syncSelectionUi()
    backdrop.hidden = false
    focusTrap?.destroy()
    focusTrap = mountDialogFocusTrap(dialog, {
      initialFocus: pathInput,
      onClose: close
    })
    requestAnimationFrame(() => focusTrap?.focusInitial())
  }

  return {
    open,
    close,
    isOpen: () => openState,
    refreshLocale,
    destroy() {
      busy = false
      focusTrap?.destroy()
      focusTrap = null
      backdrop.remove()
    }
  }
}
