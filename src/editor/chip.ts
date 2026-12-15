import { type Extension, Prec, StateEffect, StateField } from '@codemirror/state'
import { EditorView, keymap, showTooltip, type Tooltip } from '@codemirror/view'
import { createIcon } from '../ui/icons'

export interface ChipSpec {
  pos: number
  label: string
  primaryText: string
  onPrimary: (view: EditorView) => void | Promise<void>
  secondaryText?: string
  onSecondary?: (view: EditorView) => void | Promise<void>
  dismissOnDocChange?: boolean
  timeoutMs?: number
}

interface ActiveChip {
  spec: ChipSpec
  tooltip: Tooltip
}

export const showChipEffect = StateEffect.define<ChipSpec>()
export const dismissChipEffect = StateEffect.define<void>()

const DEFAULT_TIMEOUT_MS = 12_000
const chipTimers = new WeakMap<EditorView, ReturnType<typeof setTimeout>>()

function clearChipTimer(view: EditorView): void {
  const prev = chipTimers.get(view)
  if (prev !== undefined) {
    clearTimeout(prev)
    chipTimers.delete(view)
  }
}

function buildChipTooltip(spec: ChipSpec): Tooltip {
  return {
    pos: spec.pos,
    above: true,
    arrow: true,
    create(view) {
      const dom = document.createElement('div')
      dom.className = 'lt-chip-tooltip'
      dom.setAttribute('role', 'region')
      dom.setAttribute('aria-label', spec.label)

      const labelEl = document.createElement('span')
      labelEl.className = 'lt-chip-label'
      labelEl.textContent = spec.label

      const primaryBtn = document.createElement('button')
      primaryBtn.type = 'button'
      primaryBtn.className = 'lt-btn lt-btn-sm lt-primary-btn lt-chip-primary'
      primaryBtn.textContent = `${spec.primaryText} ↵`
      primaryBtn.addEventListener('mousedown', (e) => e.preventDefault())
      primaryBtn.addEventListener('click', () => {
        dismissChip(view)
        void Promise.resolve(spec.onPrimary(view)).catch(() => undefined)
      })

      dom.append(labelEl, primaryBtn)

      if (spec.secondaryText && spec.onSecondary) {
        const secondaryHandler = spec.onSecondary
        const secondaryBtn = document.createElement('button')
        secondaryBtn.type = 'button'
        secondaryBtn.className = 'lt-btn lt-btn-sm lt-chip-secondary'
        secondaryBtn.textContent = spec.secondaryText
        secondaryBtn.addEventListener('mousedown', (e) => e.preventDefault())
        secondaryBtn.addEventListener('click', () => {
          dismissChip(view)
          void Promise.resolve(secondaryHandler(view)).catch(() => undefined)
        })
        dom.append(secondaryBtn)
      }

      const closeBtn = document.createElement('button')
      closeBtn.type = 'button'
      closeBtn.className = 'lt-icon-btn lt-chip-close'
      closeBtn.setAttribute('aria-label', 'Dismiss')
      closeBtn.title = 'Dismiss (Esc)'
      closeBtn.append(createIcon('close'))
      closeBtn.addEventListener('mousedown', (e) => e.preventDefault())
      closeBtn.addEventListener('click', () => dismissChip(view))
      dom.append(closeBtn)

      return { dom }
    }
  }
}

export const chipField = StateField.define<ActiveChip | null>({
  create: () => null,
  update(value, tr) {
    for (const e of tr.effects) {
      if (e.is(dismissChipEffect)) return null
      if (e.is(showChipEffect)) {
        const pos = Math.max(0, Math.min(tr.state.doc.length, e.value.pos))
        const spec = { ...e.value, pos }
        return { spec, tooltip: buildChipTooltip(spec) }
      }
    }
    if (!value) return null
    if (tr.docChanged) {
      if (value.spec.dismissOnDocChange !== false) return null
      const pos = tr.changes.mapPos(value.spec.pos)
      const spec = { ...value.spec, pos }
      return { spec, tooltip: buildChipTooltip(spec) }
    }
    return value
  },
  provide: (field) => showTooltip.compute([field], (state) => state.field(field)?.tooltip ?? null)
})

const chipKeymap = Prec.high(
  keymap.of([
    {
      key: 'Enter',
      run(view) {
        const active = view.state.field(chipField, false)
        if (!active) return false
        const { onPrimary } = active.spec
        dismissChip(view)
        void Promise.resolve(onPrimary(view)).catch(() => undefined)
        return true
      }
    },
    {
      key: 'Escape',
      run(view) {
        const active = view.state.field(chipField, false)
        if (!active) return false
        dismissChip(view)
        return true
      }
    }
  ])
)

export function chipExtension(): Extension {
  return [chipField, chipKeymap]
}

export function showChip(view: EditorView, spec: ChipSpec): void {
  clearChipTimer(view)
  if (!view.state.field(chipField, false) && view.state.field(chipField, false) === undefined) {
    return
  }
  view.dispatch({ effects: showChipEffect.of(spec) })
  const timeoutMs = spec.timeoutMs === undefined ? DEFAULT_TIMEOUT_MS : spec.timeoutMs
  if (timeoutMs > 0) {
    const timer = setTimeout(() => {
      chipTimers.delete(view)
      try {
        if (view.dom?.isConnected !== false) {
          dismissChip(view)
        }
      } catch {
        // View may already be destroyed.
      }
    }, timeoutMs)
    chipTimers.set(view, timer)
  }
}

export function dismissChip(view: EditorView): void {
  clearChipTimer(view)
  if (view.state.field(chipField, false) === null || view.state.field(chipField, false) === undefined) return
  view.dispatch({ effects: dismissChipEffect.of() })
}
