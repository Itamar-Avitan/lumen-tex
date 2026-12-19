import { foldService } from '@codemirror/language'
import type { EditorState } from '@codemirror/state'
import { EditorView } from '@codemirror/view'
import { analysisField } from './analysis'

const SECTION_LEVELS: Record<string, number> = {
  part: 0,
  chapter: 1,
  section: 2,
  subsection: 3,
  subsubsection: 4
}

const HEADING_RE = /\\(part|chapter|section|subsection|subsubsection)\*?(?:\[[^\]]*\])?\s*\{/
const ENV_TOKEN_SOURCE = /\\(begin|end)\s*\{([^{}\s]+)\}/.source
const END_DOC_RE = /\\end\s*\{document\}/

function stripLatexComment(line: string): string {
  for (let i = 0; i < line.length; i++) {
    if (line[i] === '\\') {
      i++
      continue
    }
    if (line[i] === '%') return line.slice(0, i)
  }
  return line
}

function isVisualModeState(state: EditorState): boolean {
  const attrs = state.facet(EditorView.editorAttributes) as Array<{ class?: string }>
  return attrs.some((a) => String(a?.class ?? '').split(/\s+/).includes('cm-rt-visual'))
}

function findHeadingFold(state: EditorState, lineNo: number, lineEnd: number, level: number): { from: number; to: number } | null {
  const doc = state.doc
  let endLineNo = lineNo
  for (let n = lineNo + 1; n <= doc.lines; n++) {
    const clean = stripLatexComment(doc.line(n).text)
    if (END_DOC_RE.test(clean)) break
    const m = HEADING_RE.exec(clean)
    if (m && SECTION_LEVELS[m[1]] <= level) break
    endLineNo = n
  }
  while (endLineNo > lineNo && doc.line(endLineNo).text.trim() === '') {
    endLineNo--
  }
  if (endLineNo <= lineNo) return null
  const to = doc.line(endLineNo).to
  return to > lineEnd ? { from: lineEnd, to } : null
}

function findEnvFold(
  state: EditorState,
  lineNo: number,
  lineEnd: number,
  envName: string,
  restOfStartLine: string
): { from: number; to: number } | null {
  const doc = state.doc
  let depth = 1
  const startRe = new RegExp(ENV_TOKEN_SOURCE, 'g')
  let m: RegExpExecArray | null
  while ((m = startRe.exec(restOfStartLine)) !== null) {
    if (m[2] !== envName) continue
    depth += m[1] === 'begin' ? 1 : -1
    if (depth === 0) return null
  }

  for (let n = lineNo + 1; n <= doc.lines; n++) {
    const clean = stripLatexComment(doc.line(n).text)
    const lineRe = new RegExp(ENV_TOKEN_SOURCE, 'g')
    while ((m = lineRe.exec(clean)) !== null) {
      if (m[2] !== envName) continue
      depth += m[1] === 'begin' ? 1 : -1
      if (depth === 0) {
        if (n <= lineNo + 1) return null
        const to = doc.line(n - 1).to
        return to > lineEnd ? { from: lineEnd, to } : null
      }
    }
  }
  return null
}

/**
 * CodeMirror fold service for LaTeX `\part`..`\subsubsection` sections and `\begin{env}...\end{env}` blocks.
 * Explicitly skips the preamble region covered by `PreambleWidget` in Visual mode so they never overlap.
 */
export const latexFoldService = foldService.of((state, lineStart, lineEnd) => {
  const a = state.field(analysisField, false)
  const docStart = a?.scan.documentStart ?? null
  if (isVisualModeState(state) && docStart !== null && lineStart < docStart) {
    return null
  }

  const line = state.doc.lineAt(lineStart)
  const clean = stripLatexComment(line.text)

  const heading = HEADING_RE.exec(clean)
  if (heading) {
    return findHeadingFold(state, line.number, lineEnd, SECTION_LEVELS[heading[1]])
  }

  const envRe = new RegExp(ENV_TOKEN_SOURCE, 'g')
  let envMatch: RegExpExecArray | null
  while ((envMatch = envRe.exec(clean)) !== null) {
    if (envMatch[1] !== 'begin') continue
    const rest = clean.slice(envMatch.index + envMatch[0].length)
    const fold = findEnvFold(state, line.number, lineEnd, envMatch[2], rest)
    if (fold) return fold
  }

  return null
})
