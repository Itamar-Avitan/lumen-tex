// Scroll-synced, line-aligned Review Rail UI (Current file + Overview + inline composer + track cards + GitHub/Agent badges).
import type { EditorState, Extension } from '@codemirror/state'
import type { EditorView } from '@codemirror/view'
import { copyTextToClipboard } from '../clipboard'
import { uiLanguage, uiPlural, uiText } from '../i18n/index'
import { formatKeys, formatShortcut } from '../shortcuts'
import type { ReviewState, ReviewSuggestion, ReviewThread } from '../protocol'
import {
  type RailGeomInput,
  type RailPlacement,
  type RailSink,
  railGeometryExtension,
  railSinkFacet,
  scheduleRailMeasure
} from '../editor/rail-layout'
import {
  type ComposerState,
  DRAFT_ANCHOR_ID,
  closeComposer,
  composerField,
  normActiveFile,
  reviewAnchorsField,
  reviewDataField,
  setReviewHoverId
} from '../editor/review'
import { type TrackedChange, resolveTracked, trackedField } from '../editor/track-changes'
import { openContextMenu } from './context-menu'
import { agentIcon, checkIcon, createIcon, githubIcon, moreIcon, overleafIcon, xIcon } from './icons'

const RAIL_WIDTH_KEY = 'lumen-tex.railWidth'
const RAIL_TAB_KEY = 'lumen-tex.railTab'
const MIN_RAIL_W = 190
const MAX_RAIL_W = 480
const DEFAULT_RAIL_W = 260
const NARROW_COL_THRESHOLD = 490
const MIN_EDITOR_WIDTH_WITH_WIDE_RAIL = 300

export type RailTab = 'current' | 'overview'
export type RailFilter = 'open' | 'all'

export interface ReviewRailOptions {
  onAddComment: (text: string) => Promise<void> | void
  onAddSuggestion: (proposedText: string, rationale: string) => Promise<void> | void
  onReplyThread: (threadId: string, text: string) => Promise<void> | void
  onToggleResolveThread: (threadId: string) => Promise<void> | void
  onDeleteThread: (threadId: string) => Promise<void> | void
  onAcceptSuggestion: (suggestionId: string) => Promise<void> | void
  onRejectSuggestion: (suggestionId: string) => Promise<void> | void
  onDeleteSuggestion: (suggestionId: string) => Promise<void> | void
  onAcceptTrackGroup?: (ids: readonly string[]) => Promise<void> | void
  onRejectTrackGroup?: (ids: readonly string[]) => Promise<void> | void
  onAcceptAllInFile?: () => Promise<void> | void
  onRejectAllInFile?: () => Promise<void> | void
  onAcceptAllFromAgent?: (agentLabel?: string) => Promise<void> | void
  onPublishToGitHub?: (itemId?: string) => Promise<void> | void
  onFocusItem: (item: ReviewThread | ReviewSuggestion) => void
  onFocusTrackGroup?: (records: readonly TrackedChange[]) => void
  onEditInPlaceInstead?: () => void
  onExportReviewNotes: () => void
  onImportLatexMarkup: () => void
  onExportChangesMarkup?: () => void
  onOpenExternalUrl?: (url: string) => void
  onSelectInsertedText?: (from: number, to: number) => void
  onCopyDeletedText?: (text: string) => void
  onHoverItem?: (id: string | null) => void
  onClose?: () => void
  getSelectionPreview?: () => string
}

export interface ReviewRailController {
  element: HTMLElement
  getExtension(): Extension
  attachView(view: EditorView, observeWidthEl?: HTMLElement | null): void
  setOpen(open: boolean): void
  isOpen(): boolean
  setTab(tab: RailTab): void
  setActiveFile(file: string): void
  setActiveId(id: string | null): void
  setHoverId(id: string | null): void
  setReviewState(state: ReviewState, driftedIds?: ReadonlySet<string>): void
  announce(message: string): void
  refreshLocale?(): void
  destroy(): void
}

function djb2(str: string): number {
  let hash = 5381
  for (let i = 0; i < str.length; i += 1) {
    hash = ((hash << 5) + hash + str.charCodeAt(i)) | 0
  }
  return Math.abs(hash)
}

export function avatarInitials(author: string): string {
  const words = author.trim().split(/\s+/).filter(Boolean)
  if (words.length === 0) return '?'
  const first = Array.from(words[0])[0] ?? '?'
  if (words.length === 1) return first.toUpperCase()
  const last = Array.from(words[words.length - 1])[0] ?? ''
  return `${first}${last}`.toUpperCase()
}

export function avatarColors(author: string): {
  hue: number
  lightBg: string
  lightFg: string
  darkBg: string
  darkFg: string
} {
  const hue = (djb2(author || 'Author') % 12) * 30
  return {
    hue,
    lightBg: `oklch(0.80 0.10 ${hue})`,
    lightFg: `oklch(0.30 0.06 ${hue})`,
    darkBg: `oklch(0.42 0.09 ${hue})`,
    darkFg: `oklch(0.95 0.02 ${hue})`
  }
}

export function formatRelativeTime(ts: number, now = Date.now(), locale?: string): string {
  const diffSec = Math.round((ts - now) / 1000)
  const abs = Math.abs(diffSec)
  try {
    const rtf = new Intl.RelativeTimeFormat(locale ?? uiLanguage(), { numeric: 'auto' })
    if (abs < 45) return rtf.format(diffSec, 'second')
    const diffMin = Math.round(diffSec / 60)
    if (Math.abs(diffMin) < 60) return rtf.format(diffMin, 'minute')
    const diffHr = Math.round(diffMin / 60)
    if (Math.abs(diffHr) < 24) return rtf.format(diffHr, 'hour')
    const diffDay = Math.round(diffHr / 24)
    if (Math.abs(diffDay) < 30) return rtf.format(diffDay, 'day')
    const diffMonth = Math.round(diffDay / 30)
    if (Math.abs(diffMonth) < 12) return rtf.format(diffMonth, 'month')
    return rtf.format(Math.round(diffDay / 365), 'year')
  } catch {
    return new Date(ts).toLocaleDateString()
  }
}

interface TrackGroupModel {
  groupId: string
  records: TrackedChange[]
  author: string
  from: number
  to: number
  line: number
  createdAt: number
  updatedAt: number
  orphaned: boolean
  summaryKind: 'insert' | 'delete' | 'replace' | 'move'
  deletedText: string
  insertedText: string
  live: boolean
}

type RailCardModel =
  | { kind: 'thread'; id: string; thread: ReviewThread; line: number; drifted: boolean; ambiguous: boolean; from: number; to: number }
  | { kind: 'suggestion'; id: string; suggestion: ReviewSuggestion; line: number; drifted: boolean; ambiguous: boolean; from: number; to: number }
  | { kind: 'track'; id: string; group: TrackGroupModel }
  | { kind: 'draft'; id: string; composer: ComposerState; line: number; collapsed: boolean }

interface CardEntry {
  id: string
  el: HTMLElement
  signature: string
  lastPlacementY: number | null
  hasMeasured: boolean
}

function readPersistedWidth(): number {
  try {
    const raw = localStorage.getItem(RAIL_WIDTH_KEY)
    const n = raw ? Number(raw) : NaN
    if (Number.isFinite(n) && n >= MIN_RAIL_W && n <= MAX_RAIL_W) return n
  } catch {
    // Ignore storage errors
  }
  return DEFAULT_RAIL_W
}

function writePersistedWidth(w: number): void {
  try {
    localStorage.setItem(RAIL_WIDTH_KEY, String(Math.round(w)))
  } catch {
    // Ignore storage errors
  }
}

function readPersistedTab(): RailTab {
  try {
    return localStorage.getItem(RAIL_TAB_KEY) === 'overview' ? 'overview' : 'current'
  } catch {
    return 'current'
  }
}

function writePersistedTab(tab: RailTab): void {
  try {
    localStorage.setItem(RAIL_TAB_KEY, tab)
  } catch {
    // Ignore storage errors
  }
}

function groupTrackedRecords(state: EditorState, activeFile: string): TrackGroupModel[] {
  const tracked = state.field(trackedField, false)
  if (!tracked || tracked.list.length === 0) return []
  const byGroup = new Map<string, TrackedChange[]>()
  for (const rec of tracked.list) {
    const arr = byGroup.get(rec.groupId) ?? []
    arr.push(rec)
    byGroup.set(rec.groupId, arr)
  }

  const head = state.selection.main.head
  const groups: TrackGroupModel[] = []
  for (const [groupId, records] of byGroup) {
    records.sort((a, b) => a.from - b.from)
    const minFrom = Math.min(...records.map((r) => r.from))
    const maxTo = Math.max(...records.map((r) => r.to))
    const clampedFrom = Math.max(0, Math.min(state.doc.length, minFrom))
    const line = state.doc.lineAt(clampedFrom).number
    const hasIns = records.some((r) => r.kind === 'insert')
    const hasDel = records.some((r) => r.kind === 'delete')
    const insertedText = records
      .filter((r) => r.kind === 'insert')
      .map((r) => state.doc.sliceString(r.from, r.to))
      .join(' … ')
    const deletedText = records
      .filter((r) => r.kind === 'delete')
      .map((r) => r.text)
      .join(' … ')

    let summaryKind: TrackGroupModel['summaryKind'] = 'insert'
    if (hasIns && hasDel) {
      const del = records.find((r) => r.kind === 'delete')!
      const ins = records.find((r) => r.kind === 'insert')!
      summaryKind = del.from === ins.from ? 'replace' : 'move'
    } else if (hasDel) {
      summaryKind = 'delete'
    }

    const live = records.some((r) => r.kind === 'insert' && head >= r.from && head <= r.to)
    groups.push({
      groupId,
      records,
      author: records[0].author,
      from: clampedFrom,
      to: Math.max(clampedFrom, Math.min(state.doc.length, maxTo)),
      line,
      createdAt: Math.min(...records.map((r) => r.createdAt)),
      updatedAt: Math.max(...records.map((r) => r.updatedAt)),
      orphaned: records.some((r) => r.orphaned),
      summaryKind,
      deletedText,
      insertedText,
      live
    })
  }
  void activeFile
  groups.sort((a, b) => a.from - b.from || a.groupId.localeCompare(b.groupId))
  return groups
}

function buildAvatar(author: string): HTMLElement {
  const av = document.createElement('span')
  av.className = 'lt-rail-avatar'
  av.setAttribute('aria-hidden', 'true')
  av.textContent = avatarInitials(author)
  const c = avatarColors(author)
  av.style.setProperty('--lt-avatar-bg', c.lightBg)
  av.style.setProperty('--lt-avatar-fg', c.lightFg)
  av.style.setProperty('--lt-avatar-bg-dark', c.darkBg)
  av.style.setProperty('--lt-avatar-fg-dark', c.darkFg)
  return av
}

function buildTimeNode(ts: number): HTMLTimeElement {
  const timeEl = document.createElement('time')
  timeEl.className = 'lt-rail-time'
  timeEl.dateTime = new Date(ts).toISOString()
  timeEl.dataset.ts = String(ts)
  timeEl.title = new Date(ts).toLocaleString()
  timeEl.textContent = formatRelativeTime(ts)
  return timeEl
}

function autosizeTextarea(ta: HTMLTextAreaElement): void {
  ta.style.height = 'auto'
  const lineH = 18
  const maxH = lineH * 6 + 10
  ta.style.height = `${Math.min(maxH, Math.max(26, ta.scrollHeight))}px`
}

export function createReviewRail(options: ReviewRailOptions): ReviewRailController {
  const root = document.createElement('aside')
  root.className = 'lt-review-rail'
  root.setAttribute('aria-label', uiText('railAriaLabel'))
  root.hidden = true

  let widthPx = readPersistedWidth()
  root.style.setProperty('--lt-rail-w', `${widthPx}px`)

  let open = false
  let tab: RailTab = readPersistedTab()
  let filter: RailFilter = 'open'
  let showResolved = false
  let narrowMode = false
  let overlayExpanded = false
  let activeFile = ''
  let activeId: string | null = null
  let hoverId: string | null = null
  let reviewState: ReviewState = { version: 1, threads: [], suggestions: [] }
  let driftedIds: ReadonlySet<string> = new Set()
  let viewRef: EditorView | null = null
  let widthObserver: ResizeObserver | null = null
  let widthTargetEl: HTMLElement | null = null

  function isNarrowForWidth(w: number): boolean {
    return w > 0 && w < NARROW_COL_THRESHOLD
  }

  function effectiveInlineWidthFor(w: number): number {
    if (w <= 0) return widthPx
    const maxInline = Math.max(MIN_RAIL_W, Math.min(MAX_RAIL_W, w - MIN_EDITOR_WIDTH_WITH_WIDE_RAIL))
    return Math.max(MIN_RAIL_W, Math.min(widthPx, maxInline))
  }

  function applyEffectiveRailCssWidth(containerWidth?: number): void {
    const w = containerWidth ?? widthTargetEl?.clientWidth ?? root.parentElement?.clientWidth ?? 0
    const eff = overlayExpanded ? widthPx : effectiveInlineWidthFor(w)
    root.style.setProperty('--lt-rail-w', `${Math.round(eff)}px`)
    resizer.setAttribute('aria-valuemax', String(maxRailWidthForContainer(w)))
    resizer.setAttribute('aria-valuenow', String(Math.round(eff)))
  }

  function syncNarrowMode(explicitWidth?: number): void {
    const w = explicitWidth ?? widthTargetEl?.clientWidth ?? root.parentElement?.clientWidth ?? 0
    if (w <= 0) return
    const nextNarrow = isNarrowForWidth(w)
    const changed = nextNarrow !== narrowMode
    narrowMode = nextNarrow
    if (!narrowMode) overlayExpanded = false
    applyEffectiveRailCssWidth(w)
    if (changed) {
      updateNarrowClasses()
      if (viewRef) scheduleRailMeasure(viewRef)
    }
  }

  const expandedReplies = new Set<string>()
  const collapsedOverviewFiles = new Set<string>()
  const cardEntries = new Map<string, CardEntry>()
  const notchEls = new Map<string, HTMLElement>()
  const cardHeights = new Map<string, number>()

  let lastPlacements: RailPlacement[] = []

  // ---- Resizer
  let activeDragCleanup: (() => void) | null = null
  const resizer = document.createElement('div')
  resizer.className = 'lt-rail-resizer'
  resizer.tabIndex = 0
  resizer.setAttribute('role', 'separator')
  resizer.setAttribute('aria-orientation', 'vertical')
  resizer.setAttribute('aria-label', 'Resize review rail')
  resizer.setAttribute('aria-valuemin', String(MIN_RAIL_W))
  resizer.setAttribute('aria-valuemax', String(MAX_RAIL_W))
  resizer.setAttribute('aria-valuenow', String(Math.round(widthPx)))

  function maxRailWidthForContainer(explicitContainerW?: number): number {
    if (overlayExpanded) {
      const vw = typeof window !== 'undefined' && window.innerWidth > 0 ? window.innerWidth : MAX_RAIL_W * 2
      return Math.max(MIN_RAIL_W, Math.min(MAX_RAIL_W, Math.floor(vw * 0.85)))
    }
    const containerW = explicitContainerW ?? widthTargetEl?.clientWidth ?? root.parentElement?.clientWidth ?? 0
    if (containerW > 0) {
      return Math.max(MIN_RAIL_W, Math.min(MAX_RAIL_W, containerW - MIN_EDITOR_WIDTH_WITH_WIDE_RAIL))
    }
    return MAX_RAIL_W
  }

  function applyRailWidth(nextRaw: number, persist: boolean): void {
    const maxW = maxRailWidthForContainer()
    const next = Math.max(MIN_RAIL_W, Math.min(maxW, Math.round(nextRaw)))
    widthPx = next
    root.style.setProperty('--lt-rail-w', `${next}px`)
    resizer.setAttribute('aria-valuemax', String(maxW))
    resizer.setAttribute('aria-valuenow', String(next))
    if (persist) writePersistedWidth(next)
    if (viewRef) scheduleRailMeasure(viewRef)
  }

  resizer.addEventListener('pointerdown', (downEvent) => {
    if (narrowMode && !overlayExpanded) return
    downEvent.preventDefault()
    activeDragCleanup?.()
    const startX = downEvent.clientX
    const startW = Number(resizer.getAttribute('aria-valuenow')) || widthPx
    resizer.classList.add('is-dragging')
    document.body.classList.add('lt-resizing')
    const onMove = (moveEvent: PointerEvent) => {
      applyRailWidth(startW + (startX - moveEvent.clientX), false)
    }
    const finishDrag = (persist: boolean) => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      window.removeEventListener('pointercancel', onCancel)
      window.removeEventListener('blur', onBlur)
      resizer.classList.remove('is-dragging')
      document.body.classList.remove('lt-resizing')
      activeDragCleanup = null
      if (persist) writePersistedWidth(widthPx)
      syncNarrowMode()
    }
    const onUp = () => finishDrag(true)
    const onCancel = () => finishDrag(false)
    const onBlur = () => finishDrag(false)
    activeDragCleanup = () => finishDrag(false)
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    window.addEventListener('pointercancel', onCancel)
    window.addEventListener('blur', onBlur)
  })
  resizer.addEventListener('keydown', (e) => {
    if (narrowMode && !overlayExpanded) return
    const step = e.shiftKey ? 32 : 12
    const curW = Number(resizer.getAttribute('aria-valuenow')) || widthPx
    if (e.key === 'ArrowLeft') {
      e.preventDefault()
      applyRailWidth(curW + step, true)
    } else if (e.key === 'ArrowRight') {
      e.preventDefault()
      applyRailWidth(curW - step, true)
    } else if (e.key === 'Home') {
      e.preventDefault()
      applyRailWidth(MIN_RAIL_W, true)
    } else if (e.key === 'End') {
      e.preventDefault()
      applyRailWidth(maxRailWidthForContainer(), true)
    }
  })
  resizer.addEventListener('dblclick', () => {
    if (narrowMode && !overlayExpanded) return
    applyRailWidth(DEFAULT_RAIL_W, true)
  })
  root.append(resizer)

  // Always-available expand toggle shown in narrow 28px strip so user can open/resize Review Notes even with PDF wide
  const narrowExpandBtn = document.createElement('button')
  narrowExpandBtn.type = 'button'
  narrowExpandBtn.className = 'lt-icon-btn lt-rail-narrow-expand'
  narrowExpandBtn.title = uiText('railAriaLabel')
  narrowExpandBtn.setAttribute('aria-label', uiText('railAriaLabel'))
  narrowExpandBtn.append(createIcon('rail', 'lt-icon lt-icon-sm'))
  narrowExpandBtn.addEventListener('click', (e) => {
    e.stopPropagation()
    overlayExpanded = true
    updateNarrowClasses()
    applyEffectiveRailCssWidth()
    refreshAll()
    currentTabBtn.focus()
  })
  root.append(narrowExpandBtn)

  const onOverlayKeyDown = (e: KeyboardEvent) => {
    if (e.key === 'Escape' && open && narrowMode && overlayExpanded) {
      e.preventDefault()
      overlayExpanded = false
      updateNarrowClasses()
      applyEffectiveRailCssWidth()
      refreshAll()
      viewRef?.focus()
    }
  }
  if (typeof document !== 'undefined') {
    document.addEventListener('keydown', onOverlayKeyDown)
  }

  // ---- Header
  const header = document.createElement('header')
  header.className = 'lt-rail-head'

  const tabGroup = document.createElement('div')
  tabGroup.className = 'lt-rail-tabs'
  tabGroup.setAttribute('role', 'tablist')

  const currentTabBtn = document.createElement('button')
  currentTabBtn.type = 'button'
  currentTabBtn.className = 'lt-rail-tab'
  currentTabBtn.setAttribute('role', 'tab')
  currentTabBtn.addEventListener('click', () => setTab('current'))

  const overviewTabBtn = document.createElement('button')
  overviewTabBtn.type = 'button'
  overviewTabBtn.className = 'lt-rail-tab'
  overviewTabBtn.setAttribute('role', 'tab')
  overviewTabBtn.addEventListener('click', () => setTab('overview'))

  tabGroup.append(currentTabBtn, overviewTabBtn)

  const filterSelect = document.createElement('select')
  filterSelect.className = 'lt-rail-filter'
  filterSelect.setAttribute('aria-label', 'Filter review items')
  const optOpen = document.createElement('option')
  optOpen.value = 'open'
  optOpen.textContent = uiText('railFilterOpen')
  const optAll = document.createElement('option')
  optAll.value = 'all'
  optAll.textContent = uiText('railFilterAll')
  filterSelect.append(optOpen, optAll)
  filterSelect.value = filter
  filterSelect.addEventListener('change', () => {
    filter = filterSelect.value === 'all' ? 'all' : 'open'
    showResolved = filter === 'all'
    refreshAll()
  })

  const moreBtn = document.createElement('button')
  moreBtn.type = 'button'
  moreBtn.className = 'lt-icon-btn lt-rail-more-btn'
  moreBtn.title = uiText('moreActions')
  moreBtn.setAttribute('aria-label', uiText('moreActions'))
  moreBtn.append(moreIcon())
  moreBtn.addEventListener('click', (e) => {
    e.stopPropagation()
    const rect = moreBtn.getBoundingClientRect()
    const hasAgentSuggestions = reviewState.suggestions.some((s) => s.source === 'agent' && s.status === 'pending')
    const hasGithub =
      reviewState.threads.some((t) => t.source === 'github') ||
      reviewState.suggestions.some((s) => s.source === 'github')
    openContextMenu(
      [
        {
          id: 'export-notes',
          label: uiText('exportReviewNotes'),
          onSelect: () => options.onExportReviewNotes()
        },
        {
          id: 'import-markup',
          label: uiText('railImportMarkup'),
          onSelect: () => options.onImportLatexMarkup()
        },
        {
          id: 'export-changes',
          label: uiText('railExportMarkup'),
          disabled: !options.onExportChangesMarkup,
          onSelect: () => options.onExportChangesMarkup?.()
        },
        { kind: 'separator' },
        {
          id: 'accept-all-file',
          label: uiText('railAcceptAllInFile'),
          disabled: Boolean(viewRef?.state.readOnly),
          onSelect: () => {
            if (options.onAcceptAllInFile) {
              void options.onAcceptAllInFile()
            } else if (viewRef) {
              const ids = viewRef.state.field(trackedField, false)?.list.map((r) => r.id) ?? []
              if (ids.length > 0) resolveTracked(viewRef, ids, 'accept')
            }
            announce(uiText('railAcceptAllInFile'))
          }
        },
        {
          id: 'reject-all-file',
          label: uiText('railRejectAllInFile'),
          disabled: Boolean(viewRef?.state.readOnly),
          onSelect: () => {
            if (options.onRejectAllInFile) {
              void options.onRejectAllInFile()
            } else if (viewRef) {
              const ids = viewRef.state.field(trackedField, false)?.list.map((r) => r.id) ?? []
              if (ids.length > 0) resolveTracked(viewRef, ids, 'reject')
            }
            announce(uiText('railRejectAllInFile'))
          }
        },
        {
          id: 'accept-all-agent',
          label: uiText('railAcceptAllAgent'),
          disabled: !hasAgentSuggestions || Boolean(viewRef?.state.readOnly),
          onSelect: () => void options.onAcceptAllFromAgent?.()
        },
        ...(options.onPublishToGitHub && hasGithub
          ? [
              {
                id: 'publish-gh',
                label: uiText('ghPublishToPr'),
                onSelect: () => void options.onPublishToGitHub?.()
              }
            ]
          : []),
        { kind: 'separator' },
        {
          kind: 'checkbox',
          id: 'show-resolved',
          label: uiText('railShowResolved'),
          checked: showResolved,
          onSelect: () => {
            showResolved = !showResolved
            filter = showResolved ? 'all' : 'open'
            filterSelect.value = filter
            refreshAll()
          }
        }
      ],
      { x: rect.left, y: rect.bottom + 4 },
      { container: root.closest<HTMLElement>('.lt-app') ?? document.body }
    )
  })

  header.append(tabGroup, filterSelect, moreBtn)
  root.append(header)

  // ---- Viewport (Current file aligned rail)
  const viewportEl = document.createElement('div')
  viewportEl.className = 'lt-rail-viewport'
  viewportEl.style.position = 'relative'

  const unanchoredEl = document.createElement('div')
  unanchoredEl.className = 'lt-rail-unanchored'
  unanchoredEl.style.position = 'absolute'
  unanchoredEl.style.top = '0'
  unanchoredEl.style.left = '0'
  unanchoredEl.style.right = '0'
  unanchoredEl.style.zIndex = '4'
  unanchoredEl.hidden = true

  const trackEl = document.createElement('div')
  trackEl.className = 'lt-rail-track'
  trackEl.style.position = 'absolute'
  trackEl.style.top = '0'
  trackEl.style.left = '0'
  trackEl.style.right = '0'

  viewportEl.append(trackEl, unanchoredEl)
  viewportEl.addEventListener(
    'wheel',
    (e) => {
      if (viewRef && tab === 'current') {
        viewRef.scrollDOM.scrollTop += e.deltaY
      }
    },
    { passive: true }
  )

  // ---- Overview list
  const overviewEl = document.createElement('div')
  overviewEl.className = 'lt-rail-overview'
  overviewEl.hidden = true

  // ---- Live region
  const liveRegion = document.createElement('div')
  liveRegion.className = 'lt-sr-only'
  liveRegion.setAttribute('aria-live', 'polite')

  root.append(viewportEl, overviewEl, liveRegion)

  function announce(message: string): void {
    liveRegion.textContent = message
  }

  // ---- ResizeObserver on cards
  const cardResizeObserver =
    typeof ResizeObserver !== 'undefined'
      ? new ResizeObserver((entries) => {
          let changed = false
          for (const entry of entries) {
            const el = entry.target as HTMLElement
            const id = el.dataset.cardId
            if (!id) continue
            const h = Math.ceil(entry.borderBoxSize?.[0]?.blockSize ?? el.getBoundingClientRect().height)
            if (h > 0 && cardHeights.get(id) !== h) {
              cardHeights.set(id, h)
              changed = true
            }
          }
          if (changed && viewRef) scheduleRailMeasure(viewRef)
        })
      : null

  // ---- 60s relative timestamp refresh
  const timeTimer = setInterval(() => {
    const now = Date.now()
    for (const timeEl of root.querySelectorAll<HTMLTimeElement>('time[data-ts]')) {
      const ts = Number(timeEl.dataset.ts)
      if (Number.isFinite(ts)) timeEl.textContent = formatRelativeTime(ts, now)
    }
  }, 60_000)

  // ---- Rail keyboard navigation
  root.addEventListener('keydown', (e) => {
    const target = e.target as HTMLElement | null
    if (target && (target.tagName === 'TEXTAREA' || target.tagName === 'INPUT' || target.tagName === 'SELECT')) {
      if (e.key === 'Escape') {
        e.preventDefault()
        if (viewRef) {
          closeComposer(viewRef)
          viewRef.focus()
        }
      }
      return
    }

    const cards = [...root.querySelectorAll<HTMLElement>('.lt-rail-card[tabindex="0"]')]
    const currentIdx = target ? cards.indexOf(target.closest('.lt-rail-card') as HTMLElement) : -1

    if (e.key === 'ArrowDown' && cards.length > 0) {
      e.preventDefault()
      const next = cards[(currentIdx + 1) % cards.length]
      next?.focus()
    } else if (e.key === 'ArrowUp' && cards.length > 0) {
      e.preventDefault()
      const prev = cards[(currentIdx - 1 + cards.length) % cards.length]
      prev?.focus()
    } else if (e.key === 'Enter' && currentIdx >= 0) {
      e.preventDefault()
      cards[currentIdx]?.click()
    } else if (e.key === 'Escape') {
      e.preventDefault()
      if (narrowMode && overlayExpanded) {
        overlayExpanded = false
        updateNarrowClasses()
      }
      viewRef?.focus()
    }
  })

  function updateNarrowClasses(): void {
    root.classList.toggle('lt-rail-narrow', narrowMode && !overlayExpanded)
    root.classList.toggle('lt-rail-overlay', narrowMode && overlayExpanded)
  }

  function updateTabCounts(): void {
    const normActive = activeFile ? normActiveFile(activeFile) : ''
    const currentThreads = reviewState.threads.filter(
      (t) => (!normActive || normActiveFile(t.anchor.file) === normActive) && (showResolved || t.status !== 'resolved')
    ).length
    const currentSugs = reviewState.suggestions.filter(
      (s) =>
        s.source !== 'track' &&
        (!normActive || normActiveFile(s.anchor.file) === normActive) &&
        (showResolved || s.status === 'pending' || s.status === 'drifted')
    ).length
    const trackCount = viewRef ? groupTrackedRecords(viewRef.state, activeFile).length : 0
    const curTotal = currentThreads + currentSugs + trackCount

    const allOpenThreads = reviewState.threads.filter((t) => showResolved || t.status !== 'resolved').length
    const allOpenSugs = reviewState.suggestions.filter(
      (s) => showResolved || s.status === 'pending' || s.status === 'drifted'
    ).length
    const ovTotal = allOpenThreads + allOpenSugs

    currentTabBtn.textContent = `${uiText('railCurrentFile')} (${curTotal})`
    overviewTabBtn.textContent = `${uiText('railOverview')} (${ovTotal})`
    currentTabBtn.setAttribute('aria-selected', tab === 'current' ? 'true' : 'false')
    overviewTabBtn.setAttribute('aria-selected', tab === 'overview' ? 'true' : 'false')
    currentTabBtn.classList.toggle('is-active', tab === 'current')
    overviewTabBtn.classList.toggle('is-active', tab === 'overview')
    viewportEl.hidden = tab !== 'current'
    overviewEl.hidden = tab !== 'overview'
  }

  function buildModelsForState(state: EditorState): { aligned: RailCardModel[]; unanchored: RailCardModel[] } {
    const anchors = state.field(reviewAnchorsField, false)
    const composer = state.field(composerField, false) ?? null
    const data = state.field(reviewDataField, false)
    const normActive = activeFile ? normActiveFile(activeFile) : normActiveFile(data?.activeFile ?? '')

    const aligned: RailCardModel[] = []
    const unanchored: RailCardModel[] = []

    for (const t of reviewState.threads) {
      if (normActive && normActiveFile(t.anchor.file) !== normActive) continue
      if (!showResolved && t.status === 'resolved') continue
      const resolved = anchors?.byId.get(t.id)
      const isDrifted = Boolean(resolved?.drifted || t.status === 'drifted' || driftedIds.has(t.id))
      const isAmbiguous = Boolean(resolved?.ambiguous)
      const line = resolved?.line ?? Math.max(1, t.anchor.line || 1)
      const model: RailCardModel = {
        kind: 'thread',
        id: t.id,
        thread: t,
        line,
        drifted: isDrifted,
        ambiguous: isAmbiguous,
        from: resolved?.from ?? 0,
        to: resolved?.to ?? 0
      }
      if (isAmbiguous && (t.anchor.line < 1 || t.anchor.line > state.doc.lines)) {
        unanchored.push(model)
      } else {
        aligned.push(model)
      }
    }

    for (const s of reviewState.suggestions) {
      if (s.source === 'track') continue
      if (normActive && normActiveFile(s.anchor.file) !== normActive) continue
      if (!showResolved && s.status !== 'pending' && s.status !== 'drifted') continue
      const resolved = anchors?.byId.get(s.id)
      const isDrifted = Boolean(resolved?.drifted || s.status === 'drifted' || driftedIds.has(s.id))
      const isAmbiguous = Boolean(resolved?.ambiguous)
      const line = resolved?.line ?? Math.max(1, s.anchor.line || 1)
      const model: RailCardModel = {
        kind: 'suggestion',
        id: s.id,
        suggestion: s,
        line,
        drifted: isDrifted,
        ambiguous: isAmbiguous,
        from: resolved?.from ?? 0,
        to: resolved?.to ?? 0
      }
      if (isAmbiguous && (s.anchor.line < 1 || s.anchor.line > state.doc.lines)) {
        unanchored.push(model)
      } else {
        aligned.push(model)
      }
    }

    for (const group of groupTrackedRecords(state, activeFile)) {
      aligned.push({ kind: 'track', id: `trk-grp:${group.groupId}`, group })
    }

    if (composer) {
      aligned.push({
        kind: 'draft',
        id: DRAFT_ANCHOR_ID,
        composer,
        line: state.doc.lineAt(Math.max(0, Math.min(state.doc.length, composer.from))).number,
        collapsed: composer.from === composer.to
      })
    }

    return { aligned, unanchored }
  }

  function renderThreadCard(
    card: HTMLElement,
    model: Extract<RailCardModel, { kind: 'thread' }>,
    isActive: boolean
  ): void {
    const t = model.thread
    const rootMsg = t.messages[0]
    const author = rootMsg?.author ?? 'Reviewer'
    card.dataset.kind = 'thread'
    card.dataset.state = t.status === 'resolved' ? 'resolved' : model.drifted ? 'drifted' : isActive ? 'active' : 'compact'
    card.setAttribute('aria-label', uiText('railCommentByOnLine', { author, line: model.line }))

    const head = document.createElement('div')
    head.className = 'lt-rail-card-head'
    const meta = document.createElement('div')
    meta.className = 'lt-rail-card-meta'
    meta.append(buildAvatar(author))

    const authorSpan = document.createElement('span')
    authorSpan.className = 'lt-rail-author'
    authorSpan.textContent = author
    meta.append(authorSpan, buildTimeNode(t.updatedAt))

    if (t.source === 'github') {
      const ghBadge = document.createElement('span')
      ghBadge.className = 'lt-rail-badge lt-rail-badge-github'
      ghBadge.append(githubIcon('lt-icon lt-icon-xs'), document.createTextNode(uiText('collabGitHub')))
      if (t.external?.url) {
        ghBadge.style.cursor = 'pointer'
        ghBadge.addEventListener('click', (e) => {
          e.stopPropagation()
          options.onOpenExternalUrl?.(t.external!.url!)
        })
      }
      meta.append(ghBadge)
    } else if (t.source === 'overleaf') {
      const olBadge = document.createElement('span')
      olBadge.className = 'lt-rail-badge lt-rail-badge-overleaf'
      olBadge.append(overleafIcon('lt-icon lt-icon-xs'), document.createTextNode(uiText('collabOverleaf')))
      meta.append(olBadge)
    }

    if (model.drifted) {
      const b = document.createElement('span')
      b.className = 'lt-rail-badge lt-rail-badge-warn'
      b.textContent = `⚠ ${uiText('driftedAnchor')}`
      meta.append(b)
    } else if (t.status === 'resolved') {
      const b = document.createElement('span')
      b.className = 'lt-rail-badge lt-rail-badge-resolved'
      b.textContent = uiText('resolve')
      meta.append(b)
    }
    if (t.conflicted) {
      const b = document.createElement('span')
      b.className = 'lt-rail-badge lt-rail-badge-warn'
      b.textContent = uiText('conflictedRecord')
      meta.append(b)
    }

    const menuBtn = document.createElement('button')
    menuBtn.type = 'button'
    menuBtn.className = 'lt-icon-btn lt-rail-card-menu'
    menuBtn.title = uiText('moreActions')
    menuBtn.setAttribute('aria-label', uiText('moreActions'))
    menuBtn.append(moreIcon())
    menuBtn.addEventListener('click', (e) => {
      e.stopPropagation()
      const rect = menuBtn.getBoundingClientRect()
      openContextMenu(
        [
          {
            id: 'resolve',
            label: t.status === 'resolved' ? uiText('reopen') : uiText('resolve'),
            disabled: Boolean(t.readOnly || t.conflicted),
            onSelect: () => void options.onToggleResolveThread(t.id)
          },
          ...(t.source === 'github' && options.onPublishToGitHub
            ? [
                {
                  id: 'publish-gh',
                  label: uiText('ghPublishToPr'),
                  onSelect: () => void options.onPublishToGitHub?.(t.id)
                }
              ]
            : []),
          {
            id: 'delete',
            label: uiText('deleteComment'),
            disabled: Boolean(t.readOnly || t.conflicted),
            onSelect: () => void options.onDeleteThread(t.id)
          }
        ],
        { x: rect.left, y: rect.bottom + 2 },
        { container: root.closest<HTMLElement>('.lt-app') ?? document.body }
      )
    })

    head.append(meta, menuBtn)
    card.append(head)

    if (t.anchor.anchorText) {
      const quote = document.createElement('blockquote')
      quote.className = 'lt-rail-quote'
      quote.textContent = `“${t.anchor.anchorText.replace(/\s+/g, ' ').trim()}”`
      card.append(quote)
    }

    const body = document.createElement('div')
    body.className = 'lt-rail-body'
    if (rootMsg) {
      const msgEl = document.createElement('p')
      msgEl.className = 'lt-rail-msg-text'
      msgEl.textContent = rootMsg.text
      body.append(msgEl)
    }

    const replies = t.messages.slice(1)
    if (!isActive && replies.length > 0) {
      const countEl = document.createElement('div')
      countEl.className = 'lt-rail-replies-summary'
      countEl.textContent = uiPlural('railRepliesCount', replies.length)
      body.append(countEl)
    } else if (isActive) {
      if (replies.length > 0) {
        const listEl = document.createElement('div')
        listEl.className = 'lt-rail-replies'
        const showAll = expandedReplies.has(t.id) || replies.length <= 4
        const visible = showAll ? replies : [replies[0], ...replies.slice(-2)]
        const hiddenCount = replies.length - visible.length

        replies.forEach((r, idx) => {
          if (!showAll && idx === 1 && hiddenCount > 0) {
            const moreRepliesBtn = document.createElement('button')
            moreRepliesBtn.type = 'button'
            moreRepliesBtn.className = 'lt-rail-link-btn'
            moreRepliesBtn.textContent = uiText('railShowMore', { n: hiddenCount })
            moreRepliesBtn.addEventListener('click', (e) => {
              e.stopPropagation()
              expandedReplies.add(t.id)
              refreshAll()
            })
            listEl.append(moreRepliesBtn)
          }
          if (!showAll && idx > 0 && idx < replies.length - 2) return
          const item = document.createElement('div')
          item.className = 'lt-rail-reply-item'
          const rHead = document.createElement('div')
          rHead.className = 'lt-rail-reply-head'
          const rAuth = document.createElement('strong')
          rAuth.textContent = r.author
          rHead.append(rAuth, buildTimeNode(r.createdAt))
          const rBody = document.createElement('div')
          rBody.className = 'lt-rail-reply-text'
          rBody.textContent = r.text
          item.append(rHead, rBody)
          listEl.append(item)
        })
        body.append(listEl)
      }

      if (!t.readOnly && !t.conflicted) {
        const replyWrap = document.createElement('div')
        replyWrap.className = 'lt-rail-reply-box'
        const ta = document.createElement('textarea')
        ta.rows = 1
        ta.className = 'lt-rail-textarea'
        ta.placeholder = `${uiText('reply')}…`
        ta.setAttribute('aria-label', uiText('reply'))
        ta.addEventListener('click', (e) => e.stopPropagation())
        ta.addEventListener('input', () => autosizeTextarea(ta))
        ta.addEventListener('keydown', (e) => {
          if (e.key === 'Enter' && !e.shiftKey) {
            e.preventDefault()
            const text = ta.value.trim()
            if (text) {
              ta.value = ''
              autosizeTextarea(ta)
              void options.onReplyThread(t.id, text)
              announce(uiText('reply'))
            }
          }
        })
        replyWrap.append(ta)
        body.append(replyWrap)

        const footer = document.createElement('div')
        footer.className = 'lt-rail-card-foot'
        const resolveBtn = document.createElement('button')
        resolveBtn.type = 'button'
        resolveBtn.className = 'lt-rail-btn'
        resolveBtn.textContent = t.status === 'resolved' ? uiText('reopen') : uiText('resolve')
        resolveBtn.addEventListener('click', (e) => {
          e.stopPropagation()
          void options.onToggleResolveThread(t.id)
        })
        const sendBtn = document.createElement('button')
        sendBtn.type = 'button'
        sendBtn.className = 'lt-rail-btn lt-rail-btn-primary'
        sendBtn.textContent = uiText('reply')
        sendBtn.addEventListener('click', (e) => {
          e.stopPropagation()
          const text = ta.value.trim()
          if (text) {
            ta.value = ''
            autosizeTextarea(ta)
            void options.onReplyThread(t.id, text)
          } else {
            ta.focus()
          }
        })
        footer.append(resolveBtn, sendBtn)
        body.append(footer)
      }
    }
    card.append(body)
  }

  function renderSuggestionCard(
    card: HTMLElement,
    model: Extract<RailCardModel, { kind: 'suggestion' }>,
    isActive: boolean
  ): void {
    const s = model.suggestion
    card.dataset.kind = 'suggestion'
    card.dataset.state = model.drifted ? 'drifted' : isActive ? 'active' : 'compact'
    card.setAttribute('aria-label', uiText('railSuggestionByOnLine', { author: s.author, line: model.line }))

    const head = document.createElement('div')
    head.className = 'lt-rail-card-head'
    const meta = document.createElement('div')
    meta.className = 'lt-rail-card-meta'
    meta.append(buildAvatar(s.author))
    const authorSpan = document.createElement('span')
    authorSpan.className = 'lt-rail-author'
    authorSpan.textContent = s.author
    meta.append(authorSpan, buildTimeNode(s.updatedAt))

    if (s.source === 'agent') {
      const b = document.createElement('span')
      b.className = 'lt-rail-badge lt-rail-badge-agent'
      b.append(agentIcon('lt-icon lt-icon-xs'), document.createTextNode(s.agent?.label || uiText('askAgentBadge')))
      meta.append(b)
    } else if (s.source === 'github') {
      const b = document.createElement('span')
      b.className = 'lt-rail-badge lt-rail-badge-github'
      b.append(githubIcon('lt-icon lt-icon-xs'), document.createTextNode(uiText('collabGitHub')))
      meta.append(b)
    } else if (s.source === 'track' && s.track) {
      const b = document.createElement('span')
      b.className = 'lt-rail-badge'
      b.textContent = s.track.kind === 'delete' ? uiText('trackDeleted') : uiText('trackAdded')
      meta.append(b)
    } else {
      const b = document.createElement('span')
      b.className = 'lt-rail-badge'
      b.textContent = uiText('proposedChange')
      meta.append(b)
    }
    if (s.source === 'track' && s.track?.orphaned) {
      const b = document.createElement('span')
      b.className = 'lt-rail-badge lt-rail-badge-warn'
      b.textContent = `⚠ ${uiText('orphanedChange')}`
      meta.append(b)
    } else if (model.drifted) {
      const b = document.createElement('span')
      b.className = 'lt-rail-badge lt-rail-badge-warn'
      b.textContent = `⚠ ${uiText('driftedAnchor')}`
      meta.append(b)
    }

    const actions = document.createElement('div')
    actions.className = 'lt-rail-inline-actions'
    const isTrackOrphaned = Boolean(s.source === 'track' && s.track?.orphaned)
    const disabledReason = viewRef?.state.readOnly
      ? uiText('readOnly')
      : s.readOnly
        ? uiText('conflictedRecord')
        : model.drifted && !isTrackOrphaned
          ? uiText('driftedAnchor')
          : ''

    const accBtn = document.createElement('button')
    accBtn.type = 'button'
    accBtn.className = 'lt-icon-btn lt-rail-accept-btn'
    accBtn.setAttribute('aria-label', uiText('acceptSuggestionBy', { author: s.author }))
    accBtn.title = disabledReason || uiText('acceptSuggestionBy', { author: s.author })
    accBtn.disabled = Boolean(disabledReason)
    accBtn.append(checkIcon())
    accBtn.addEventListener('click', (e) => {
      e.stopPropagation()
      void options.onAcceptSuggestion(s.id)
      announce(uiText('acceptSuggestionBy', { author: s.author }))
    })

    const rejBtn = document.createElement('button')
    rejBtn.type = 'button'
    rejBtn.className = 'lt-icon-btn lt-rail-reject-btn'
    rejBtn.setAttribute('aria-label', uiText('rejectSuggestionBy', { author: s.author }))
    rejBtn.title = viewRef?.state.readOnly
      ? uiText('readOnly')
      : isTrackOrphaned
        ? uiText('orphanedChange')
        : uiText('rejectSuggestionBy', { author: s.author })
    rejBtn.disabled = Boolean(viewRef?.state.readOnly || s.readOnly || isTrackOrphaned)
    rejBtn.append(xIcon())
    rejBtn.addEventListener('click', (e) => {
      e.stopPropagation()
      void options.onRejectSuggestion(s.id)
      announce(uiText('rejectSuggestionBy', { author: s.author }))
    })

    actions.append(accBtn, rejBtn)
    head.append(meta, actions)
    card.append(head)

    const diff = document.createElement('div')
    diff.className = 'lt-rail-diff'
    if (s.source === 'track' && s.track) {
      if (s.track.kind === 'delete') {
        const del = document.createElement('div')
        del.className = 'lt-rail-diff-del'
        del.textContent = `− ${s.track.text}`
        diff.append(del)
      } else {
        const ins = document.createElement('div')
        ins.className = 'lt-rail-diff-ins'
        ins.textContent = `+ ${s.proposedText}`
        diff.append(ins)
      }
    } else {
      if (s.anchor.originalText) {
        const del = document.createElement('div')
        del.className = 'lt-rail-diff-del'
        del.textContent = `− ${s.anchor.originalText}`
        diff.append(del)
      }
      const ins = document.createElement('div')
      ins.className = 'lt-rail-diff-ins'
      ins.textContent = `+ ${s.proposedText || '(delete)'}`
      diff.append(ins)
    }
    card.append(diff)

    if (s.rationale) {
      const rat = document.createElement('p')
      rat.className = 'lt-rail-rationale'
      rat.textContent = s.rationale
      card.append(rat)
    }

    if (s.source === 'agent' && options.onAcceptAllFromAgent) {
      const foot = document.createElement('div')
      foot.className = 'lt-rail-card-foot'
      const allAgentBtn = document.createElement('button')
      allAgentBtn.type = 'button'
      allAgentBtn.className = 'lt-rail-link-btn'
      allAgentBtn.textContent = uiText('railAcceptAllAgent')
      allAgentBtn.disabled = Boolean(viewRef?.state.readOnly)
      allAgentBtn.addEventListener('click', (e) => {
        e.stopPropagation()
        void options.onAcceptAllFromAgent?.(s.agent?.label)
      })
      foot.append(allAgentBtn)
      card.append(foot)
    }
  }

  function renderOrPatchTrackCard(
    card: HTMLElement,
    model: Extract<RailCardModel, { kind: 'track' }>,
    isActive: boolean
  ): void {
    const g = model.group
    const existingBody = card.querySelector<HTMLElement>('.lt-rail-track-body')
    card.dataset.kind = 'track'
    card.dataset.state = g.orphaned ? 'drifted' : isActive ? 'active' : 'compact'
    if (g.live) card.dataset.live = 'true'
    else delete card.dataset.live
    card.setAttribute('aria-label', uiText('railSuggestionByOnLine', { author: g.author, line: g.line }))

    const summaryLabel =
      g.summaryKind === 'insert'
        ? `${uiText('trackAdded')}: “${g.insertedText}”`
        : g.summaryKind === 'delete'
          ? `${uiText('trackDeleted')}: “${g.deletedText}”`
          : g.summaryKind === 'move'
            ? `${uiText('trackMoved')}: “${g.deletedText}”`
            : `${uiText('trackReplaced')} “${g.deletedText}” → “${g.insertedText}”`

    const ro = Boolean(viewRef?.state.readOnly)
    const ids = g.records.map((r) => r.id)
    const trackKey = `${g.orphaned ? 1 : 0}:${ro ? 1 : 0}:${g.summaryKind}:${ids.join(',')}`

    if (existingBody && card.dataset.trackBuilt === 'true' && card.dataset.trackKey === trackKey) {
      const textNode = existingBody.querySelector<HTMLElement>('.lt-rail-track-summary')
      if (textNode) textNode.textContent = summaryLabel
      const timeEl = card.querySelector<HTMLTimeElement>('time[data-ts]')
      if (timeEl) {
        timeEl.dataset.ts = String(g.updatedAt)
        timeEl.dateTime = new Date(g.updatedAt).toISOString()
        timeEl.textContent = formatRelativeTime(g.updatedAt)
      }
      return
    }

    card.textContent = ''
    card.dataset.trackBuilt = 'true'
    card.dataset.trackKey = trackKey

    const head = document.createElement('div')
    head.className = 'lt-rail-card-head'
    const meta = document.createElement('div')
    meta.className = 'lt-rail-card-meta'
    meta.append(buildAvatar(g.author))
    const authorSpan = document.createElement('span')
    authorSpan.className = 'lt-rail-author'
    authorSpan.textContent = g.author
    meta.append(authorSpan, buildTimeNode(g.updatedAt))

    if (g.orphaned) {
      const b = document.createElement('span')
      b.className = 'lt-rail-badge lt-rail-badge-warn'
      b.textContent = `⚠ ${uiText('orphanedChange')}`
      meta.append(b)
    }

    const actions = document.createElement('div')
    actions.className = 'lt-rail-inline-actions'

    const accBtn = document.createElement('button')
    accBtn.type = 'button'
    accBtn.className = 'lt-icon-btn lt-rail-accept-btn'
    accBtn.setAttribute('aria-label', uiText('acceptSuggestionBy', { author: g.author }))
    accBtn.title = ro ? uiText('readOnly') : uiText('acceptSuggestionBy', { author: g.author })
    accBtn.disabled = ro
    accBtn.append(checkIcon())
    accBtn.addEventListener('click', (e) => {
      e.stopPropagation()
      if (options.onAcceptTrackGroup) void options.onAcceptTrackGroup(ids)
      else if (viewRef) resolveTracked(viewRef, ids, 'accept')
      announce(uiText('acceptSuggestionBy', { author: g.author }))
    })

    const rejBtn = document.createElement('button')
    rejBtn.type = 'button'
    rejBtn.className = 'lt-icon-btn lt-rail-reject-btn'
    rejBtn.setAttribute('aria-label', uiText('rejectSuggestionBy', { author: g.author }))
    rejBtn.title = ro ? uiText('readOnly') : g.orphaned ? uiText('orphanedChange') : uiText('rejectSuggestionBy', { author: g.author })
    rejBtn.disabled = ro || g.orphaned
    rejBtn.append(xIcon())
    rejBtn.addEventListener('click', (e) => {
      e.stopPropagation()
      if (options.onRejectTrackGroup) void options.onRejectTrackGroup(ids)
      else if (viewRef) resolveTracked(viewRef, ids, 'reject')
      announce(uiText('rejectSuggestionBy', { author: g.author }))
    })

    actions.append(accBtn, rejBtn)
    head.append(meta, actions)
    card.append(head)

    const body = document.createElement('div')
    body.className = 'lt-rail-body lt-rail-track-body'
    const summaryEl = document.createElement('div')
    summaryEl.className = `lt-rail-track-summary lt-rail-track-${g.summaryKind}`
    summaryEl.textContent = summaryLabel
    body.append(summaryEl)

    if (g.orphaned) {
      const foot = document.createElement('div')
      foot.className = 'lt-rail-card-foot'
      if (g.deletedText) {
        const copyBtn = document.createElement('button')
        copyBtn.type = 'button'
        copyBtn.className = 'lt-rail-link-btn'
        copyBtn.textContent = uiText('copyDeletedText')
        copyBtn.addEventListener('click', (e) => {
          e.stopPropagation()
          if (options.onCopyDeletedText) options.onCopyDeletedText(g.deletedText)
          else void copyTextToClipboard(g.deletedText)
        })
        foot.append(copyBtn)
      }
      if (g.insertedText) {
        const selBtn = document.createElement('button')
        selBtn.type = 'button'
        selBtn.className = 'lt-rail-link-btn'
        selBtn.textContent = uiText('selectInsertedText')
        selBtn.addEventListener('click', (e) => {
          e.stopPropagation()
          if (options.onSelectInsertedText) options.onSelectInsertedText(g.from, g.to)
          else if (viewRef) {
            viewRef.dispatch({ selection: { anchor: g.from, head: g.to } })
            viewRef.focus()
          }
        })
        foot.append(selBtn)
      }
      body.append(foot)
    }

    card.append(body)
  }

  function renderDraftCard(card: HTMLElement, model: Extract<RailCardModel, { kind: 'draft' }>): void {
    const c = model.composer
    card.dataset.kind = 'draft'
    card.dataset.state = 'active'
    card.setAttribute('aria-label', c.mode === 'comment' ? uiText('addComment', { keys: '' }) : uiText('suggestEdit', { keys: '' }))

    const head = document.createElement('div')
    head.className = 'lt-rail-card-head'
    const title = document.createElement('strong')
    const submitKeys = formatKeys('Mod-Enter')
    title.textContent = c.mode === 'comment' ? uiText('addComment', { keys: submitKeys }) : uiText('suggestEdit', { keys: submitKeys })
    head.append(title)
    card.append(head)

    if (model.collapsed && c.initialText) {
      const warn = document.createElement('div')
      warn.className = 'lt-rail-badge lt-rail-badge-warn'
      warn.textContent = uiText('anchorChangedOutside')
      card.append(warn)
    }

    const ta = document.createElement('textarea')
    ta.className = 'lt-rail-textarea lt-rail-draft-input'
    ta.rows = 3
    ta.placeholder = c.mode === 'comment' ? uiText('commentPlaceholder') : uiText('suggestionPlaceholder')
    if (c.mode === 'suggestion') {
      ta.value = c.initialText ?? options.getSelectionPreview?.() ?? ''
    }
    ta.addEventListener('click', (e) => e.stopPropagation())
    ta.addEventListener('input', () => autosizeTextarea(ta))

    let ratInput: HTMLInputElement | null = null
    card.append(ta)
    if (c.mode === 'suggestion') {
      ratInput = document.createElement('input')
      ratInput.type = 'text'
      ratInput.className = 'lt-rail-input'
      ratInput.placeholder = uiText('rationalePlaceholder')
      ratInput.addEventListener('click', (e) => e.stopPropagation())
      card.append(ratInput)
    }

    const submit = () => {
      const text = ta.value.trim()
      if (c.mode === 'comment') {
        if (!text) return
        void options.onAddComment(text)
        announce('Comment added')
      } else {
        void options.onAddSuggestion(ta.value, ratInput?.value.trim() ?? '')
        announce('Suggestion added')
      }
      if (viewRef) closeComposer(viewRef)
    }

    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
        e.preventDefault()
        e.stopPropagation()
        submit()
      } else if (e.key === 'Escape') {
        e.preventDefault()
        e.stopPropagation()
        if (viewRef) {
          closeComposer(viewRef)
          viewRef.focus()
        }
      }
    }
    ta.addEventListener('keydown', onKeyDown)
    ratInput?.addEventListener('keydown', onKeyDown)

    const foot = document.createElement('div')
    foot.className = 'lt-rail-card-foot'
    if (c.mode === 'suggestion' && options.onEditInPlaceInstead) {
      const editInPlaceBtn = document.createElement('button')
      editInPlaceBtn.type = 'button'
      editInPlaceBtn.className = 'lt-rail-link-btn'
      editInPlaceBtn.textContent = uiText('editInPlaceInstead')
      editInPlaceBtn.addEventListener('click', (e) => {
        e.stopPropagation()
        if (viewRef) closeComposer(viewRef)
        options.onEditInPlaceInstead?.()
      })
      foot.append(editInPlaceBtn)
    }

    const cancelBtn = document.createElement('button')
    cancelBtn.type = 'button'
    cancelBtn.className = 'lt-rail-btn'
    cancelBtn.textContent = uiText('cancel')
    cancelBtn.addEventListener('click', (e) => {
      e.stopPropagation()
      if (viewRef) {
        closeComposer(viewRef)
        viewRef.focus()
      }
    })

    const submitBtn = document.createElement('button')
    submitBtn.type = 'button'
    submitBtn.className = 'lt-rail-btn lt-rail-btn-primary'
    submitBtn.textContent = uiText('submitCommentHint', { keys: formatKeys('Mod-Enter') })
    submitBtn.addEventListener('click', (e) => {
      e.stopPropagation()
      submit()
    })

    foot.append(cancelBtn, submitBtn)
    card.append(foot)

    queueMicrotask(() => {
      if (ta.isConnected) ta.focus()
    })
  }

  function createOrUpdateCard(model: RailCardModel, isActive: boolean, isHovered: boolean): CardEntry {
    const sig =
      model.kind === 'thread'
        ? `thr:${model.thread.updatedAt}:${model.thread.status}:${model.thread.messages.length}:${isActive}:${model.drifted}:${expandedReplies.has(model.id)}`
        : model.kind === 'suggestion'
          ? `sug:${model.suggestion.updatedAt}:${model.suggestion.status}:${isActive}:${model.drifted}:${viewRef?.state.readOnly}`
          : model.kind === 'track'
            ? `trk:${model.group.updatedAt}:${model.group.deletedText}:${model.group.insertedText}:${model.group.records.map((r) => r.id).join(',')}:${model.group.summaryKind}:${isActive}:${model.group.orphaned}:${model.group.live}:${viewRef?.state.readOnly}`
            : `draft:${model.composer.mode}:${model.collapsed}`

    let entry = cardEntries.get(model.id)
    if (!entry) {
      const el = document.createElement('article')
      el.className = 'lt-rail-card'
      el.tabIndex = 0
      el.setAttribute('role', 'article')
      el.dataset.cardId = model.id
      el.addEventListener('mouseenter', () => {
        if (model.kind === 'thread' || model.kind === 'suggestion') {
          if (viewRef) setReviewHoverId(viewRef, model.id)
          options.onHoverItem?.(model.id)
        }
      })
      el.addEventListener('mouseleave', () => {
        if (model.kind === 'thread' || model.kind === 'suggestion') {
          if (viewRef) setReviewHoverId(viewRef, null)
          options.onHoverItem?.(null)
        }
      })
      el.addEventListener('click', () => {
        if (narrowMode && !overlayExpanded) {
          overlayExpanded = true
          updateNarrowClasses()
        }
        if (model.kind === 'thread') {
          activeId = model.id
          options.onFocusItem(model.thread)
          refreshAll()
        } else if (model.kind === 'suggestion') {
          activeId = model.id
          options.onFocusItem(model.suggestion)
          refreshAll()
        } else if (model.kind === 'track') {
          activeId = model.id
          options.onFocusTrackGroup?.(model.group.records)
          refreshAll()
        }
      })
      cardResizeObserver?.observe(el)
      entry = { id: model.id, el, signature: '', lastPlacementY: null, hasMeasured: false }
      cardEntries.set(model.id, entry)
    }

    if (isHovered) entry.el.dataset.hover = 'true'
    else delete entry.el.dataset.hover

    if (entry.signature !== sig) {
      entry.signature = sig
      if (model.kind === 'track') {
        renderOrPatchTrackCard(entry.el, model, isActive)
      } else {
        delete entry.el.dataset.trackBuilt
        entry.el.textContent = ''
        if (model.kind === 'thread') renderThreadCard(entry.el, model, isActive)
        else if (model.kind === 'suggestion') renderSuggestionCard(entry.el, model, isActive)
        else renderDraftCard(entry.el, model)
      }
    }

    return entry
  }

  function renderUnanchored(unanchored: RailCardModel[]): void {
    unanchoredEl.textContent = ''
    if (unanchored.length === 0) {
      unanchoredEl.hidden = true
      return
    }
    unanchoredEl.hidden = false
    const hdr = document.createElement('div')
    hdr.className = 'lt-rail-unanchored-head'
    hdr.textContent = uiText('railUnanchored', { n: unanchored.length })
    unanchoredEl.append(hdr)
    for (const m of unanchored) {
      const entry = createOrUpdateCard(m, m.id === activeId, m.id === hoverId)
      entry.el.style.position = 'relative'
      entry.el.style.transform = ''
      unanchoredEl.append(entry.el)
    }
  }

  function renderOverview(): void {
    overviewEl.textContent = ''
    const byFile = new Map<string, Array<{ line: number; item: ReviewThread | ReviewSuggestion }>>()
    for (const t of reviewState.threads) {
      if (!showResolved && t.status === 'resolved') continue
      const f = normActiveFile(t.anchor.file) || 'main.tex'
      const arr = byFile.get(f) ?? []
      arr.push({ line: t.anchor.line, item: t })
      byFile.set(f, arr)
    }
    for (const s of reviewState.suggestions) {
      if (!showResolved && s.status !== 'pending' && s.status !== 'drifted') continue
      const f = normActiveFile(s.anchor.file) || 'main.tex'
      const arr = byFile.get(f) ?? []
      arr.push({ line: s.anchor.line, item: s })
      byFile.set(f, arr)
    }

    if (byFile.size === 0) {
      const empty = document.createElement('div')
      empty.className = 'lt-rail-empty'
      empty.textContent = uiText('railEmptyTeaching', { keys: formatShortcut('add-comment') })
      overviewEl.append(empty)
      return
    }

    for (const [file, items] of [...byFile.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
      items.sort((a, b) => a.line - b.line)
      const group = document.createElement('section')
      group.className = 'lt-rail-overview-group'
      const tCount = items.filter((i) => 'messages' in i.item).length
      const sCount = items.length - tCount
      const hdr = document.createElement('button')
      hdr.type = 'button'
      hdr.className = 'lt-rail-overview-head'
      const collapsed = collapsedOverviewFiles.has(file)
      hdr.setAttribute('aria-expanded', collapsed ? 'false' : 'true')
      hdr.textContent = `${file} · ${tCount} comments · ${sCount} suggestions`
      hdr.addEventListener('click', () => {
        if (collapsedOverviewFiles.has(file)) collapsedOverviewFiles.delete(file)
        else collapsedOverviewFiles.add(file)
        renderOverview()
      })
      group.append(hdr)

      if (!collapsed) {
        for (const { line, item } of items) {
          const card = document.createElement('article')
          card.className = 'lt-rail-card lt-rail-overview-card'
          card.tabIndex = 0
          card.setAttribute('role', 'article')
          if ('messages' in item) {
            renderThreadCard(
              card,
              {
                kind: 'thread',
                id: item.id,
                thread: item,
                line,
                drifted: item.status === 'drifted' || driftedIds.has(item.id),
                ambiguous: false,
                from: 0,
                to: 0
              },
              false
            )
          } else {
            renderSuggestionCard(
              card,
              {
                kind: 'suggestion',
                id: item.id,
                suggestion: item,
                line,
                drifted: item.status === 'drifted' || driftedIds.has(item.id),
                ambiguous: false,
                from: 0,
                to: 0
              },
              false
            )
          }
          card.addEventListener('click', () => {
            activeId = item.id
            setTab('current')
            options.onFocusItem(item)
          })
          group.append(card)
        }
      }
      overviewEl.append(group)
    }
  }

  function reconcileAligned(placements: RailPlacement[], railOffset: number, scrollTop: number): void {
    lastPlacements = placements
    if (!viewRef) return

    const { aligned, unanchored } = buildModelsForState(viewRef.state)
    renderUnanchored(unanchored)
    const modelMap = new Map(aligned.map((m) => [m.id, m]))
    const virtualize = placements.length > 150
    const vh = viewportEl.clientHeight || 600
    const visMin = scrollTop - 1.5 * vh
    const visMax = scrollTop + 2.5 * vh

    trackEl.style.transform = `translate3d(0, ${Math.round(railOffset - scrollTop)}px, 0)`

    const keepIds = new Set<string>()
    for (const p of placements) {
      const m = modelMap.get(p.id)
      if (!m) continue
      const inRange = !virtualize || p.id === activeId || p.id === DRAFT_ANCHOR_ID || (p.y >= visMin && p.y <= visMax)
      if (!inRange) continue

      keepIds.add(p.id)
      const entry = createOrUpdateCard(m, p.id === activeId, p.id === hoverId)
      entry.el.style.position = 'absolute'
      if (!entry.hasMeasured) {
        entry.el.style.transition = 'none'
        entry.el.style.transform = `translateY(${Math.round(p.y)}px)`
        entry.hasMeasured = true
        requestAnimationFrame(() => {
          entry.el.style.transition = ''
        })
      } else {
        entry.el.style.transform = `translateY(${Math.round(p.y)}px)`
      }
      entry.lastPlacementY = p.y
      if (entry.el.parentElement !== trackEl) trackEl.append(entry.el)

      if (p.displaced) {
        let notch = notchEls.get(p.id)
        if (!notch) {
          notch = document.createElement('div')
          notch.className = 'lt-rail-notch'
          notchEls.set(p.id, notch)
          trackEl.append(notch)
        }
        notch.style.transform = `translateY(${Math.round(p.desired)}px)`
      } else {
        const notch = notchEls.get(p.id)
        if (notch) {
          notch.remove()
          notchEls.delete(p.id)
        }
      }
    }

    const unanchoredIds = new Set(unanchored.map((u) => u.id))
    for (const [id, entry] of cardEntries) {
      if (!keepIds.has(id) && !unanchoredIds.has(id)) {
        entry.el.remove()
        if (!modelMap.has(id)) {
          cardResizeObserver?.unobserve(entry.el)
          cardEntries.delete(id)
          cardHeights.delete(id)
        }
      }
    }
    for (const [id, notch] of notchEls) {
      if (!keepIds.has(id)) {
        notch.remove()
        notchEls.delete(id)
      }
    }
  }

  function refreshAll(): void {
    updateTabCounts()
    if (!open) return
    if (tab === 'overview') {
      renderOverview()
    } else if (viewRef) {
      scheduleRailMeasure(viewRef)
    }
  }

  const sink: RailSink = {
    getItems(state) {
      const { aligned } = buildModelsForState(state)
      return aligned.map((m): RailGeomInput => {
        if (m.kind === 'draft') {
          return { id: m.id, from: m.composer.from, drifted: false, line: m.line, priority: true }
        }
        if (m.kind === 'track') {
          return { id: m.id, from: m.group.from, drifted: m.group.orphaned, line: m.group.line, priority: m.id === activeId }
        }
        return { id: m.id, from: m.from, drifted: m.drifted, line: m.line, priority: m.id === activeId }
      })
    },
    getHeight(id) {
      if (narrowMode && !overlayExpanded) return 22
      return cardHeights.get(id) ?? (id === activeId || id === DRAFT_ANCHOR_ID ? 140 : 64)
    },
    getViewportElement() {
      return viewportEl
    },
    isAlignedMode() {
      return open && tab === 'current'
    },
    apply(placements, railOffset, scrollTop) {
      reconcileAligned(placements, railOffset, scrollTop)
    },
    onScroll(railOffset, scrollTop) {
      trackEl.style.transform = `translate3d(0, ${Math.round(railOffset - scrollTop)}px, 0)`
      if (lastPlacements.length > 150) {
        reconcileAligned(lastPlacements, railOffset, scrollTop)
      }
    }
  }

  const railExt: Extension = [railSinkFacet.of(sink), railGeometryExtension()]

  function setOpen(next: boolean): void {
    open = next
    root.hidden = !next
    if (!next) overlayExpanded = false
    else syncNarrowMode()
    updateNarrowClasses()
    refreshAll()
  }

  function setTab(next: RailTab): void {
    tab = next
    writePersistedTab(next)
    refreshAll()
  }

  return {
    element: root,
    getExtension() {
      return railExt
    },
    attachView(view, observeWidthEl) {
      viewRef = view
      widthObserver?.disconnect()
      widthObserver = null
      const target = observeWidthEl ?? root.parentElement
      widthTargetEl = target
      if (target && typeof ResizeObserver !== 'undefined') {
        widthObserver = new ResizeObserver((entries) => {
          const w = entries[0]?.contentRect.width ?? target.clientWidth
          syncNarrowMode(w)
        })
        widthObserver.observe(target)
      }
      if (target) syncNarrowMode(target.clientWidth)
      refreshAll()
    },
    setOpen,
    isOpen: () => open,
    setTab,
    setActiveFile(file) {
      if (activeFile !== file) {
        activeFile = file
        for (const [id, entry] of cardEntries) {
          entry.el.remove()
          cardResizeObserver?.unobserve(entry.el)
          cardEntries.delete(id)
          cardHeights.delete(id)
        }
        for (const notch of notchEls.values()) notch.remove()
        notchEls.clear()
      }
      refreshAll()
    },
    setActiveId(id) {
      activeId = id
      refreshAll()
    },
    setHoverId(id) {
      hoverId = id
      for (const [cid, entry] of cardEntries) {
        if (cid === id) entry.el.dataset.hover = 'true'
        else delete entry.el.dataset.hover
      }
    },
    setReviewState(state, nextDrifted) {
      reviewState = state
      driftedIds = nextDrifted ?? new Set()
      refreshAll()
    },
    announce,
    refreshLocale() {
      root.setAttribute('aria-label', uiText('railAriaLabel'))
      optOpen.textContent = uiText('railFilterOpen')
      optAll.textContent = uiText('railFilterAll')
      moreBtn.title = uiText('moreActions')
      moreBtn.setAttribute('aria-label', uiText('moreActions'))
      for (const [id, entry] of cardEntries) {
        if (id !== DRAFT_ANCHOR_ID) entry.signature = ''
      }
      refreshAll()
    },
    destroy() {
      activeDragCleanup?.()
      if (typeof document !== 'undefined') {
        document.removeEventListener('keydown', onOverlayKeyDown)
      }
      clearInterval(timeTimer)
      widthObserver?.disconnect()
      cardResizeObserver?.disconnect()
      cardEntries.clear()
      notchEls.clear()
      root.remove()
    }
  }
}
