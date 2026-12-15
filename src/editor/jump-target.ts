// Pure jump-target resolver for F12 / Mod-Click / Context Menu ("Go to label / citation / file / macro").
import type { EditorState } from '@codemirror/state'
import { analysisField } from './analysis'
import { CITE_COMMANDS, FILE_COMMANDS, REF_COMMANDS, projectMetadataField } from './completions'

export type JumpTarget =
  | { kind: 'label'; key: string; rel?: string; line?: number; localPos?: number }
  | { kind: 'cite'; key: string; rel?: string; line?: number }
  | { kind: 'file'; rel: string; command: string }
  | { kind: 'macro'; name: string; localPos?: number; rel?: string }

const CMD_SPAN_RE = new RegExp(
  `\\\\(${CITE_COMMANDS}|${REF_COMMANDS}|${FILE_COMMANDS})\\*?(\\[[^\\]]*\\])*\\{([^}]*)\\}`,
  'g'
)
const CITE_SET = new Set(CITE_COMMANDS.split('|'))
const REF_SET = new Set(REF_COMMANDS.split('|'))

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function isCommentedAt(lineText: string, offsetInLine: number): boolean {
  for (let i = 0; i < offsetInLine; i += 1) {
    const ch = lineText.charCodeAt(i)
    if (ch === 92) {
      i += 1
      continue
    }
    if (ch === 37) return true
  }
  return false
}

function findUncommentedMatch(docText: string, re: RegExp): number | null {
  let m: RegExpExecArray | null
  while ((m = re.exec(docText)) !== null) {
    const idx = m.index
    const lineStart = docText.lastIndexOf('\n', idx - 1) + 1
    if (!isCommentedAt(docText.slice(lineStart, idx + m[0].length), idx - lineStart)) {
      return idx
    }
  }
  return null
}

function pickCommaKey(argText: string, argDocStart: number, pos: number): string {
  const parts = argText.split(',')
  let offset = 0
  let firstNonEmpty = ''
  for (const part of parts) {
    const segStart = argDocStart + offset
    const segEnd = segStart + part.length
    const trimmed = part.trim()
    if (!firstNonEmpty && trimmed) firstNonEmpty = trimmed
    if (pos >= segStart && pos <= segEnd && trimmed) {
      return trimmed
    }
    offset += part.length + 1
  }
  return firstNonEmpty
}

function resolveTexFile(raw: string, texFiles: readonly string[]): string {
  const clean = raw.trim().replace(/\\/g, '/').replace(/^\.\//, '')
  if (!clean) return clean
  const withExt = /\.tex$/i.test(clean) ? clean : `${clean}.tex`
  const exact = texFiles.find((f) => f === clean || f === withExt)
  if (exact) return exact
  const suffix = texFiles.find((f) => f.endsWith(`/${clean}`) || f.endsWith(`/${withExt}`))
  return suffix ?? withExt
}

function resolveBibFile(raw: string, bibFiles: readonly string[]): string {
  const clean = raw.trim().replace(/\\/g, '/').replace(/^\.\//, '')
  if (!clean) return clean
  const withExt = /\.bib$/i.test(clean) ? clean : `${clean}.bib`
  return bibFiles.find((f) => f === clean || f === withExt || f.endsWith(`/${withExt}`)) ?? withExt
}

function resolveImageFile(raw: string, imageFiles: readonly string[]): string {
  const clean = raw.trim().replace(/\\/g, '/').replace(/^\.\//, '')
  if (!clean) return clean
  const found = imageFiles.find((f) => {
    if (f === clean || f.endsWith(`/${clean}`)) return true
    const dot = f.lastIndexOf('.')
    const noExt = dot >= 0 ? f.slice(0, dot) : f
    return noExt === clean || noExt.endsWith(`/${clean}`)
  })
  return found ?? clean
}

function macroTokenAt(lineText: string, col: number): string | null {
  let start = Math.min(col, lineText.length)
  while (start > 0 && /[A-Za-z@]/.test(lineText[start - 1])) start -= 1
  if (start === 0 || lineText[start - 1] !== '\\') {
    if (col < lineText.length && lineText[col] === '\\') {
      start = col + 1
    } else {
      return null
    }
  }
  // Ignore escaped backslash `\\`
  if (start >= 2 && lineText[start - 2] === '\\') return null
  let end = start
  while (end < lineText.length && /[A-Za-z@]/.test(lineText[end])) end += 1
  if (end === start) return null
  return `\\${lineText.slice(start, end)}`
}

export function jumpTargetAt(state: EditorState, pos: number): JumpTarget | null {
  const clamped = Math.max(0, Math.min(state.doc.length, pos))
  const line = state.doc.lineAt(clamped)
  const meta = state.field(projectMetadataField, false)
  const analysis = state.field(analysisField, false)

  CMD_SPAN_RE.lastIndex = 0
  let m: RegExpExecArray | null
  while ((m = CMD_SPAN_RE.exec(line.text)) !== null) {
    const spanFrom = line.from + m.index
    const spanTo = spanFrom + m[0].length
    if (clamped < spanFrom || clamped > spanTo) continue
    if (isCommentedAt(line.text, m.index)) continue

    const cmd = m[1]
    const argText = m[3]
    const openBrace = m[0].lastIndexOf('{')
    const argDocStart = spanFrom + openBrace + 1
    const key = pickCommaKey(argText, argDocStart, clamped)
    if (!key) return null

    if (REF_SET.has(cmd)) {
      const docText = state.doc.toString()
      const labelRe = new RegExp(`\\\\label\\s*\\{\\s*${escapeRegex(key)}\\s*\\}`, 'g')
      const localPos = findUncommentedMatch(docText, labelRe)
      if (localPos !== null) {
        return { kind: 'label', key, localPos }
      }
      const projLabel = meta?.labels.find((l) => l.name === key)
      if (projLabel) {
        return { kind: 'label', key, rel: projLabel.rel ?? projLabel.file, line: projLabel.line }
      }
      return null
    }

    if (CITE_SET.has(cmd)) {
      const projCite = meta?.citations.find((c) => c.key === key)
      if (projCite) {
        return { kind: 'cite', key, rel: projCite.file, line: projCite.line }
      }
      const docText = state.doc.toString()
      const bibRe = new RegExp(`\\\\bibitem(?:\\[[^\\]]*\\])?\\{\\s*${escapeRegex(key)}\\s*\\}`, 'g')
      const localPos = findUncommentedMatch(docText, bibRe)
      if (localPos !== null) {
        return { kind: 'cite', key, line: state.doc.lineAt(localPos).number }
      }
      return null
    }

    // FILE_COMMANDS
    if (cmd === 'includegraphics') {
      return { kind: 'file', rel: resolveImageFile(key, meta?.files.images ?? []), command: cmd }
    }
    if (cmd === 'bibliography' || cmd === 'addbibresource') {
      return { kind: 'file', rel: resolveBibFile(key, meta?.files.bib ?? []), command: cmd }
    }
    return { kind: 'file', rel: resolveTexFile(key, meta?.files.tex ?? []), command: cmd }
  }

  // Macro token check
  const macroName = macroTokenAt(line.text, clamped - line.from)
  if (macroName) {
    const bare = macroName.slice(1)
    if (analysis && macroName in analysis.macros) {
      const docText = state.doc.toString()
      const defRe = new RegExp(
        `\\\\(?:re|provide)?newcommand\\*?\\s*\\{?\\\\${escapeRegex(bare)}\\}?(?![A-Za-z@])|` +
          `\\\\(?:g|e|x)?def\\\\${escapeRegex(bare)}\\b|` +
          `\\\\DeclareMathOperator\\*?\\s*\\{?\\\\${escapeRegex(bare)}\\}?|` +
          `\\\\NewDocumentCommand\\s*\\{?\\\\${escapeRegex(bare)}\\}?`,
        'g'
      )
      const localPos = findUncommentedMatch(docText, defRe)
      return { kind: 'macro', name: macroName, ...(localPos !== null ? { localPos } : {}) }
    }
    const projCmd = meta?.commands?.find((c) => c.name === macroName || c.name === bare)
    if (projCmd) {
      return { kind: 'macro', name: macroName, rel: projCmd.file }
    }
  }

  return null
}

export function describeJumpTarget(target: JumpTarget): string {
  switch (target.kind) {
    case 'label':
      return `Go to \\label{${target.key}}`
    case 'cite':
      return target.rel ? `Open ${target.rel} → ${target.key}` : `Go to citation ${target.key}`
    case 'file':
      return `Open ${target.rel}`
    case 'macro':
      return `Go to \\newcommand${target.name}`
  }
}
