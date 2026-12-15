// Pure 1-D priority-pivot collision sweep and CM6 geometry/scroll sync for the Review Rail.
import {
  type EditorState,
  type Extension,
  Facet,
  StateEffect,
  StateField,
  Transaction
} from '@codemirror/state'
import { Decoration, type DecorationSet, EditorView, ViewPlugin, type ViewUpdate, WidgetType } from '@codemirror/view'
import { composerField, reviewAnchorsField, reviewDataField } from './review-anchors'

export interface RailItemGeom {
  id: string
  desired: number
  height: number
  priority: boolean
}

export interface RailPlacement {
  id: string
  y: number
  desired: number
  displaced: boolean
}

export interface RailGeomInput {
  id: string
  from: number
  drifted: boolean
  line: number
  priority: boolean
}

export interface RailSink {
  getItems(state: EditorState): RailGeomInput[]
  getHeight(id: string): number
  getViewportElement(): HTMLElement | null
  isAlignedMode(): boolean
  apply(placements: RailPlacement[], railOffset: number, scrollTop: number, bottom: number, contentHeight: number): void
  onScroll(railOffset: number, scrollTop: number): void
}

export const railSinkFacet = Facet.define<RailSink, RailSink | null>({
  combine: (values) => values[values.length - 1] ?? null
})

/** Pure, O(n log n). Cards never overlap; the active card sits exactly at its anchor when possible. */
export function layoutRail(
  items: readonly RailItemGeom[],
  gap = 8,
  minTop = 4
): { placements: RailPlacement[]; bottom: number } {
  const sorted = [...items].sort(
    (a, b) => a.desired - b.desired || Number(b.priority) - Number(a.priority) || a.id.localeCompare(b.id)
  )
  const y = new Array<number>(sorted.length)
  const pivot = sorted.findIndex((i) => i.priority)

  if (pivot < 0) {
    let cursor = minTop
    for (let i = 0; i < sorted.length; i += 1) {
      y[i] = Math.max(sorted[i].desired, cursor)
      cursor = y[i] + sorted[i].height + gap
    }
  } else {
    y[pivot] = Math.max(minTop, sorted[pivot].desired)
    for (let i = pivot + 1, c = y[pivot] + sorted[pivot].height + gap; i < sorted.length; i += 1) {
      y[i] = Math.max(sorted[i].desired, c)
      c = y[i] + sorted[i].height + gap
    }
    for (let i = pivot - 1, c = y[pivot] - gap; i >= 0; i -= 1) {
      y[i] = Math.min(sorted[i].desired, c - sorted[i].height)
      c = y[i] - gap
    }
    if (pivot > 0 && y[0] < minTop) {
      let c = minTop
      for (let i = 0; i < sorted.length; i += 1) {
        y[i] = Math.max(y[i], c)
        c = y[i] + sorted[i].height + gap
      }
    }
  }

  const placements = sorted.map((it, i) => ({
    id: it.id,
    y: y[i],
    desired: it.desired,
    displaced: Math.abs(y[i] - it.desired) > 1
  }))
  const last = sorted.length - 1
  return { placements, bottom: last < 0 ? 0 : y[last] + sorted[last].height }
}

export class SpacerWidget extends WidgetType {
  constructor(readonly px: number) {
    super()
  }

  override eq(other: WidgetType): boolean {
    return other instanceof SpacerWidget && Math.abs(other.px - this.px) < 1
  }

  override toDOM(): HTMLElement {
    const el = document.createElement('div')
    el.className = 'lt-rail-spacer'
    el.setAttribute('aria-hidden', 'true')
    el.style.height = `${Math.max(0, Math.round(this.px))}px`
    return el
  }

  override ignoreEvent(): boolean {
    return true
  }
}

export const setRailSpacer = StateEffect.define<number>()
export const measureRailEffect = StateEffect.define<null>()

export const railSpacerHeightField = StateField.define<number>({
  create: () => 0,
  update(value, tr) {
    for (const e of tr.effects) {
      if (e.is(setRailSpacer)) return Math.max(0, e.value)
    }
    return value
  }
})

export const railSpacerField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(decos, tr) {
    let nextPx: number | undefined
    for (const e of tr.effects) {
      if (e.is(setRailSpacer)) nextPx = Math.max(0, e.value)
    }
    if (nextPx !== undefined) {
      if (nextPx <= 0) return Decoration.none
      return Decoration.set([
        Decoration.widget({ widget: new SpacerWidget(nextPx), block: true, side: 1 }).range(tr.state.doc.length)
      ])
    }
    if (tr.docChanged) {
      const px = tr.state.field(railSpacerHeightField, false) ?? 0
      if (px <= 0) return Decoration.none
      return Decoration.set([
        Decoration.widget({ widget: new SpacerWidget(px), block: true, side: 1 }).range(tr.state.doc.length)
      ])
    }
    return decos
  },
  provide: (field) => EditorView.decorations.from(field)
})

const RAIL_MEASURE_KEY = { id: 'lt-rail-geometry' }

function anchorsOrItemsChanged(u: ViewUpdate): boolean {
  if (u.transactions.some((tr) => tr.effects.some((e) => e.is(measureRailEffect)))) return true
  if (u.state.field(reviewAnchorsField, false) !== u.startState.field(reviewAnchorsField, false)) return true
  if (u.state.field(reviewDataField, false) !== u.startState.field(reviewDataField, false)) return true
  if (u.state.field(composerField, false) !== u.startState.field(composerField, false)) return true
  if (u.state.facet(EditorView.decorations) !== u.startState.facet(EditorView.decorations)) return true
  return false
}

export function scheduleRailMeasure(view: EditorView): void {
  try {
    view.dispatch({ effects: measureRailEffect.of(null) })
  } catch {
    // View may be destroyed or mid-update
  }
}

export const railGeometry = ViewPlugin.fromClass(
  class {
    private destroyed = false
    private lastRailOffset = 0
    private scrollRaf = 0
    private desiredCache = new Map<string, number>()
    private lastClientWidth = -1

    constructor(private readonly view: EditorView) {
      this.lastClientWidth = view.contentDOM.clientWidth
      this.requestMeasure()
    }

    update(u: ViewUpdate): void {
      const widthNow = u.view.contentDOM.clientWidth
      const widthChanged = widthNow !== this.lastClientWidth
      if (widthChanged) this.lastClientWidth = widthNow

      const itemsChanged = anchorsOrItemsChanged(u)
      if (u.docChanged || itemsChanged || u.focusChanged || widthChanged || (u.geometryChanged && !u.viewportChanged)) {
        this.desiredCache.clear()
      }

      if (u.geometryChanged || u.viewportChanged || u.docChanged || u.focusChanged || itemsChanged || widthChanged) {
        this.requestMeasure()
      }
    }

    handleScroll(): void {
      if (this.scrollRaf) return
      this.scrollRaf = requestAnimationFrame(() => {
        this.scrollRaf = 0
        if (this.destroyed) return
        const sink = this.view.state.facet(railSinkFacet)
        if (!sink || !sink.isAlignedMode()) return
        sink.onScroll(this.lastRailOffset, this.view.scrollDOM.scrollTop)
      })
    }

    private requestMeasure(): void {
      const sink = this.view.state.facet(railSinkFacet)
      if (!sink || !sink.isAlignedMode()) return

      this.view.requestMeasure({
        key: RAIL_MEASURE_KEY,
        read: (view) => {
          const currentSink = view.state.facet(railSinkFacet)
          if (!currentSink || !currentSink.isAlignedMode()) return null
          const vpEl = currentSink.getViewportElement()
          const vpTop = vpEl ? vpEl.getBoundingClientRect().top : view.scrollDOM.getBoundingClientRect().top
          const scrollTop = view.scrollDOM.scrollTop
          const railOffset = view.documentTop + scrollTop - vpTop
          const doc = view.state.doc
          const vpFrom = view.viewport.from
          const vpTo = view.viewport.to

          const rawItems = currentSink.getItems(view.state)
          const geomItems: RailItemGeom[] = rawItems.map((it) => {
            let desired = 0
            if (it.drifted) {
              const lineNo = Math.max(1, Math.min(doc.lines, it.line || 1))
              desired = view.lineBlockAt(doc.line(lineNo).from).top
            } else {
              const pos = Math.max(0, Math.min(doc.length, it.from))
              if (pos >= vpFrom && pos <= vpTo) {
                const coords = view.coordsAtPos(pos, 1)
                if (coords) {
                  desired = coords.top - view.documentTop
                  this.desiredCache.set(it.id, desired)
                } else {
                  desired = this.desiredCache.get(it.id) ?? view.lineBlockAt(pos).top
                }
              } else {
                desired = this.desiredCache.get(it.id) ?? view.lineBlockAt(pos).top
              }
            }
            return {
              id: it.id,
              desired,
              height: currentSink.getHeight(it.id),
              priority: it.priority
            }
          })

          return {
            geomItems,
            railOffset,
            scrollTop,
            contentHeight: view.contentHeight
          }
        },
        write: (measured, view) => {
          if (this.destroyed || !measured) return
          const currentSink = view.state.facet(railSinkFacet)
          if (!currentSink || !currentSink.isAlignedMode()) return
          this.lastRailOffset = measured.railOffset
          const { placements, bottom } = layoutRail(measured.geomItems)
          const currentSpacer = view.state.field(railSpacerHeightField, false) ?? 0
          const baseContentHeight = Math.max(0, measured.contentHeight - currentSpacer)
          currentSink.apply(placements, measured.railOffset, measured.scrollTop, bottom, baseContentHeight)

          const needed = bottom > baseContentHeight ? Math.max(0, bottom - baseContentHeight + 24) : 0
          if (Math.abs(needed - currentSpacer) > 4) {
            queueMicrotask(() => {
              if (this.destroyed) return
              try {
                view.dispatch({
                  effects: setRailSpacer.of(needed),
                  annotations: Transaction.addToHistory.of(false)
                })
              } catch {
                // View may have been destroyed
              }
            })
          }
        }
      })
    }

    destroy(): void {
      this.destroyed = true
      this.desiredCache.clear()
      if (this.scrollRaf) {
        cancelAnimationFrame(this.scrollRaf)
        this.scrollRaf = 0
      }
    }
  }
)

const railScrollObserver = EditorView.domEventObservers({
  scroll(_event, view) {
    view.plugin(railGeometry)?.handleScroll()
  }
})

export function railGeometryExtension(): Extension {
  return [railSpacerHeightField, railSpacerField, railGeometry, railScrollObserver]
}
