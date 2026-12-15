import { StateField } from '@codemirror/state'
import { extractMacros, type MacroMap } from '../latex/macros'
import { prepareMath, type PreparedMath } from '../latex/math'
import { type LabelTarget, type MathConstruct, scan, type ScanResult } from '../latex/scan'

/** Everything the visual mode, completions and toolbar read about the document, recomputed
 *  once per document change (never per cursor move). */
export interface Analysis {
  scan: ScanResult
  macros: MacroMap
  /** Changes whenever the macros do; widgets compare it to know when to re-render. */
  macrosKey: string
  math: Map<MathConstruct, PreparedMath>
  /** Every label, equations included. */
  labels: Map<string, LabelTarget>
  /** `\bibitem` key → what a citation of it prints (`3`, or its `[label]`). */
  citations: Map<string, string>
  /** Folders declared via `\graphicspath{...}` in the preamble. */
  graphicsPaths: string[]
}

const GRAPHICS_PATH_RE = /\\graphicspath\s*\{((?:\{[^{}]*\}\s*)+)\}/

export function extractGraphicsPaths(preambleText: string): string[] {
  const m = GRAPHICS_PATH_RE.exec(preambleText)
  if (!m) return []
  return [...m[1].matchAll(/\{([^{}]*)\}/g)].map((g) => g[1].trim()).filter(Boolean)
}

function macrosEqual(a: MacroMap, b: MacroMap): boolean {
  const keysA = Object.keys(a)
  const keysB = Object.keys(b)
  if (keysA.length !== keysB.length) return false
  for (const k of keysA) {
    if (a[k] !== b[k]) return false
  }
  return true
}

export function analyze(text: string, prev?: Analysis): Analysis {
  const result = scan(text)
  const macros = extractMacros(text)
  const macrosKey = prev && macrosEqual(prev.macros, macros) ? prev.macrosKey : JSON.stringify(macros)
  const math = new Map<MathConstruct, PreparedMath>()
  const labels = new Map(result.labels)
  let equation = 0
  const nextNumber = () => ++equation
  const bodyStart = result.documentStart ?? 0
  for (const c of result.constructs) {
    // Math in the preamble (inside macro definitions) is never shown and takes no number.
    if (c.kind !== 'math' || c.from < bodyStart) continue
    const prepared = prepareMath(
      { env: c.env, body: text.slice(c.bodyFrom, c.bodyTo), display: c.display },
      nextNumber
    )
    math.set(c, prepared)
    for (const label of prepared.labels) {
      if (label.tag !== null) labels.set(label.key, { number: label.tag, kind: 'equation' })
    }
  }
  const citations = new Map<string, string>()
  for (const c of result.constructs) {
    if (c.kind === 'bibitem' && !citations.has(c.key)) citations.set(c.key, c.label)
  }
  const preambleSlice = result.documentStart !== null ? text.slice(0, result.documentStart) : text.slice(0, 8192)
  const graphicsPaths = extractGraphicsPaths(preambleSlice)
  return { scan: result, macros, macrosKey, math, labels, citations, graphicsPaths }
}

export const analysisField = StateField.define<Analysis>({
  create: (state) => analyze(state.doc.toString()),
  update: (value, tr) => (tr.docChanged ? analyze(tr.state.doc.toString(), value) : value)
})
