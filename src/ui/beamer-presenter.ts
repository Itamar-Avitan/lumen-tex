import { uiText } from '../i18n/index'
import type { BeamerNoteEntry } from '../protocol'
import { mountDialogFocusTrap } from './dialog-trap'
import { createIcon } from './icons'

export interface BeamerPresenterOpenOptions {
  totalSlides: number
  startSlide?: number
  notes?: BeamerNoteEntry[]
  renderSlide: (slideNumber: number, canvas: HTMLCanvasElement, maxWidth: number, maxHeight: number) => Promise<void> | void
  onSlideChange?: (slideNumber: number) => void
  onClose?: () => void
}

export interface BeamerPresenterController {
  open(opts: BeamerPresenterOpenOptions): void
  close(): void
  isOpen(): boolean
  goToSlide(slide: number): void
  setNotes(notes: BeamerNoteEntry[]): void
  refreshLocale?(): void
  destroy(): void
}

function formatDuration(totalSec: number): string {
  const s = Math.max(0, Math.floor(totalSec))
  const hrs = Math.floor(s / 3600)
  const mins = Math.floor((s % 3600) / 60)
  const secs = s % 60
  const pad = (n: number) => String(n).padStart(2, '0')
  return hrs > 0 ? `${hrs}:${pad(mins)}:${pad(secs)}` : `${pad(mins)}:${pad(secs)}`
}

export function createBeamerPresenter(): BeamerPresenterController {
  const overlay = document.createElement('div')
  overlay.className = 'lt-presenter-overlay'
  overlay.setAttribute('role', 'dialog')
  overlay.setAttribute('aria-modal', 'true')
  overlay.setAttribute('aria-label', uiText('beamerPresent'))
  overlay.hidden = true

  // Top bar
  const topBar = document.createElement('div')
  topBar.className = 'lt-presenter-topbar'

  const slideCounter = document.createElement('span')
  slideCounter.className = 'lt-presenter-counter'

  const timerBox = document.createElement('div')
  timerBox.className = 'lt-presenter-timers'
  const elapsedEl = document.createElement('span')
  elapsedEl.className = 'lt-presenter-timer'
  const slideTimerEl = document.createElement('span')
  slideTimerEl.className = 'lt-presenter-slide-timer lt-muted'
  const resetTimerBtn = document.createElement('button')
  resetTimerBtn.type = 'button'
  resetTimerBtn.className = 'lt-btn lt-btn-sm'
  resetTimerBtn.textContent = uiText('beamerResetTimer')
  timerBox.append(elapsedEl, slideTimerEl, resetTimerBtn)

  const navBox = document.createElement('div')
  navBox.className = 'lt-row-gap'
  const prevBtn = document.createElement('button')
  prevBtn.type = 'button'
  prevBtn.className = 'lt-btn lt-btn-sm'
  prevBtn.textContent = `← ${uiText('pdfPrevPage')}`
  const nextBtn = document.createElement('button')
  nextBtn.type = 'button'
  nextBtn.className = 'lt-btn lt-btn-sm'
  nextBtn.textContent = uiText('beamerNextBtn')
  const exitBtn = document.createElement('button')
  exitBtn.type = 'button'
  exitBtn.className = 'lt-btn lt-btn-sm'
  const exitText = document.createTextNode(uiText('beamerExitPresenter'))
  exitBtn.append(createIcon('close'), exitText)
  navBox.append(prevBtn, nextBtn, exitBtn)

  topBar.append(slideCounter, timerBox, navBox)

  // Main body: Current slide (left) + Next slide & Speaker notes (right)
  const mainGrid = document.createElement('div')
  mainGrid.className = 'lt-presenter-grid'

  const currentStage = document.createElement('div')
  currentStage.className = 'lt-presenter-current'
  const currentCanvas = document.createElement('canvas')
  currentCanvas.className = 'lt-presenter-canvas'
  currentStage.append(currentCanvas)

  const sidePanel = document.createElement('div')
  sidePanel.className = 'lt-presenter-side'

  const nextHeader = document.createElement('div')
  nextHeader.className = 'lt-presenter-side-title'
  nextHeader.textContent = uiText('beamerNextSlide')
  const nextStage = document.createElement('div')
  nextStage.className = 'lt-presenter-next'
  const nextCanvas = document.createElement('canvas')
  nextCanvas.className = 'lt-presenter-next-canvas'
  const nextEnd = document.createElement('div')
  nextEnd.className = 'lt-presenter-end lt-muted'
  nextEnd.textContent = uiText('beamerEndOfPresentation')
  nextEnd.hidden = true
  nextStage.append(nextCanvas, nextEnd)

  const notesHeader = document.createElement('div')
  notesHeader.className = 'lt-presenter-side-title'
  notesHeader.textContent = uiText('beamerSpeakerNotes')
  const notesBody = document.createElement('div')
  notesBody.className = 'lt-presenter-notes'

  sidePanel.append(nextHeader, nextStage, notesHeader, notesBody)
  mainGrid.append(currentStage, sidePanel)
  overlay.append(topBar, mainGrid)

  let openState = false
  let currentOpts: BeamerPresenterOpenOptions | null = null
  let currentSlide = 1
  let notesList: BeamerNoteEntry[] = []
  let startMs = 0
  let slideStartMs = 0
  let timerId: ReturnType<typeof setInterval> | null = null
  let renderSeq = 0
  let focusTrap: ReturnType<typeof mountDialogFocusTrap> | null = null

  function updateTimers(): void {
    const now = Date.now()
    elapsedEl.textContent = formatDuration((now - startMs) / 1000)
    slideTimerEl.textContent = `Slide: ${formatDuration((now - slideStartMs) / 1000)}`
  }

  function renderNotes(): void {
    notesBody.textContent = ''
    const matching = notesList.filter((n) => n.slide === currentSlide)
    if (matching.length === 0) {
      const empty = document.createElement('div')
      empty.className = 'lt-muted'
      empty.textContent = uiText('beamerNoNotes')
      notesBody.append(empty)
      return
    }
    for (const entry of matching) {
      const p = document.createElement('p')
      p.className = 'lt-presenter-note-item'
      p.textContent = entry.text
      notesBody.append(p)
    }
  }

  async function renderSlides(): Promise<void> {
    if (!currentOpts || !openState) return
    const seq = ++renderSeq
    const total = Math.max(1, currentOpts.totalSlides)
    slideCounter.textContent = uiText('beamerSlideOf', { n: currentSlide, total })
    prevBtn.disabled = currentSlide <= 1
    nextBtn.disabled = currentSlide >= total
    renderNotes()

    const curW = Math.max(320, currentStage.clientWidth - 24)
    const curH = Math.max(240, currentStage.clientHeight - 24)
    await Promise.resolve(currentOpts.renderSlide(currentSlide, currentCanvas, curW, curH)).catch(() => undefined)
    if (seq !== renderSeq || !openState) return

    if (currentSlide < total) {
      nextCanvas.hidden = false
      nextEnd.hidden = true
      const nxtW = Math.max(180, nextStage.clientWidth - 16)
      const nxtH = Math.max(120, nextStage.clientHeight - 16)
      await Promise.resolve(currentOpts.renderSlide(currentSlide + 1, nextCanvas, nxtW, nxtH)).catch(() => undefined)
    } else {
      nextCanvas.hidden = true
      nextEnd.hidden = false
    }
  }

  function goToSlide(slide: number): void {
    if (!currentOpts) return
    const total = Math.max(1, currentOpts.totalSlides)
    const clamped = Math.max(1, Math.min(total, Math.round(slide)))
    if (clamped !== currentSlide) {
      currentSlide = clamped
      slideStartMs = Date.now()
      updateTimers()
      currentOpts.onSlideChange?.(currentSlide)
    }
    void renderSlides()
  }

  function onKeyDown(e: KeyboardEvent): void {
    if (!openState) return
    if (e.key === 'Escape') {
      return
    } else if (e.key === 'ArrowRight' || e.key === 'ArrowDown' || e.key === 'PageDown' || e.key === ' ') {
      e.preventDefault()
      goToSlide(currentSlide + 1)
    } else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp' || e.key === 'PageUp') {
      e.preventDefault()
      goToSlide(currentSlide - 1)
    } else if (e.key === 'Home') {
      e.preventDefault()
      goToSlide(1)
    } else if (e.key === 'End' && currentOpts) {
      e.preventDefault()
      goToSlide(currentOpts.totalSlides)
    }
  }

  prevBtn.addEventListener('click', () => goToSlide(currentSlide - 1))
  nextBtn.addEventListener('click', () => goToSlide(currentSlide + 1))
  exitBtn.addEventListener('click', close)
  resetTimerBtn.addEventListener('click', () => {
    startMs = Date.now()
    slideStartMs = startMs
    updateTimers()
  })

  function open(opts: BeamerPresenterOpenOptions): void {
    if (!overlay.isConnected) {
      document.body.append(overlay)
    }
    currentOpts = opts
    notesList = opts.notes ?? []
    currentSlide = Math.max(1, Math.min(Math.max(1, opts.totalSlides), opts.startSlide ?? 1))
    openState = true
    overlay.hidden = false
    startMs = Date.now()
    slideStartMs = startMs
    updateTimers()
    if (timerId !== null) clearInterval(timerId)
    timerId = setInterval(updateTimers, 1000)
    document.addEventListener('keydown', onKeyDown)
    focusTrap?.destroy()
    focusTrap = mountDialogFocusTrap(overlay, { initialFocus: exitBtn, onClose: close })
    requestAnimationFrame(() => {
      focusTrap?.focusInitial()
      void renderSlides()
    })
  }

  function close(): void {
    if (!openState) return
    openState = false
    overlay.hidden = true
    if (timerId !== null) {
      clearInterval(timerId)
      timerId = null
    }
    document.removeEventListener('keydown', onKeyDown)
    focusTrap?.destroy()
    focusTrap = null
    currentOpts?.onClose?.()
  }

  return {
    open,
    close,
    isOpen: () => openState,
    goToSlide,
    setNotes(notes) {
      notesList = notes
      if (openState) renderNotes()
    },
    refreshLocale() {
      overlay.setAttribute('aria-label', uiText('beamerPresent'))
      resetTimerBtn.textContent = uiText('beamerResetTimer')
      prevBtn.textContent = `← ${uiText('pdfPrevPage')}`
      nextBtn.textContent = uiText('beamerNextBtn')
      exitText.textContent = uiText('beamerExitPresenter')
      nextHeader.textContent = uiText('beamerNextSlide')
      nextEnd.textContent = uiText('beamerEndOfPresentation')
      notesHeader.textContent = uiText('beamerSpeakerNotes')
      if (openState && currentOpts) {
        slideCounter.textContent = uiText('beamerSlideOf', {
          n: currentSlide,
          total: Math.max(1, currentOpts.totalSlides)
        })
        renderNotes()
      }
    },
    destroy() {
      close()
      overlay.remove()
    }
  }
}
