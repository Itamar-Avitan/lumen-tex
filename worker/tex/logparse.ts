// SPDX-License-Identifier: MIT
// Portions derived from shakedm100/orca-latex-preview (MIT, © 2026 Shaked M.); modified for Lumen TeX.
import type { Issue } from '../../src/protocol'

const FILE_LINE_ERROR = /^(.*?\.(?:tex|ltx|sty|cls|bib|bbl|dtx|clo|def|cfg|fd)):(\d+): (.*)$/i
const BANG_ERROR = /^! (.*)$/
const CONTEXT_LINE = /^l\.(\d+)\s?(.*)$/
const WARNING = /^(?:(LaTeX|Package|Class)\s*(\S*)\s+Warning|LaTeX Font Warning|pdfTeX warning(?: \([^)]*\))?)\s*:?\s*(.*)$/
const INPUT_LINE = /on input line (\d+)/
const BADBOX = /^((?:Overfull|Underfull) \\[hv]box .*?)(?: in paragraph at lines (\d+)--\d+| detected at line (\d+)| has occurred while \\output is active)?\s*$/

const MAX_ISSUES = 200

function normaliseFile(file: string): string {
  return file.replace(/^\.\//, '')
}

const OPEN_FILE = /^\("?((?:\.{1,2}[\\/]|[\\/]|[A-Za-z]:[\\/])[^()"\n]*?|[^()"\s]+?\.(?:tex|ltx|sty|cls|clo|cfg|def|fd|aux|bbl|toc|lof|lot|out|nav|snm|ind|gls|dtx|lua|code\.tex))(?="|\)|\s|$)/i
const QUOTED_FILE = /^\("([^"\n]+)"/
const EXTENSION = /\.[A-Za-z0-9]{1,12}$/

export function filesByLine(lines: string[]): Array<string | null> {
  const stack: Array<string | null> = []
  const current = () => {
    for (let i = stack.length - 1; i >= 0; i -= 1) if (stack[i]) return stack[i]
    return null
  }
  const result: Array<string | null> = new Array(lines.length)
  for (let i = 0; i < lines.length; i += 1) {
    result[i] = current()
    const line = lines[i]
    for (let at = 0; at < line.length; at += 1) {
      const char = line[at]
      if (char === '(') {
        const rest = line.slice(at)
        const match = QUOTED_FILE.exec(rest) ?? OPEN_FILE.exec(rest)
        const name = match?.[1].trim()
        if (name && EXTENSION.test(name)) {
          stack.push(name)
          at += match![0].length - 1
        } else stack.push(null)
      } else if (char === ')') {
        stack.pop()
      }
    }
  }
  return result
}

export function parseLog(log: string): Issue[] {
  const lines = log.split(/\r?\n/)
  const fileAt = filesByLine(lines)
  const sourceAt = (i: number) => (fileAt[i] ? normaliseFile(fileAt[i]!) : null)
  const issues: Issue[] = []
  const seen = new Set<string>()
  const push = (issue: Issue) => {
    const key = `${issue.severity}|${issue.file}|${issue.line}|${issue.message}`
    if (seen.has(key) || issues.length >= MAX_ISSUES) return
    seen.add(key)
    issues.push(issue)
  }

  for (let i = 0; i < lines.length; i += 1) {
    const text = lines[i]

    let match = FILE_LINE_ERROR.exec(text)
    if (match) {
      let message = match[3].trim()
      for (let j = i + 1; j < Math.min(lines.length, i + 8); j += 1) {
        const context = CONTEXT_LINE.exec(lines[j])
        if (context) {
          if (context[2].trim()) message += `  (near: ${context[2].trim().slice(0, 80)})`
          break
        }
      }
      push({ severity: 'error', file: normaliseFile(match[1]), line: Number(match[2]), message })
      continue
    }

    match = BANG_ERROR.exec(text)
    if (match) {
      let line: number | null = null
      for (let j = i + 1; j < Math.min(lines.length, i + 12); j += 1) {
        const context = CONTEXT_LINE.exec(lines[j])
        if (context) {
          line = Number(context[1])
          break
        }
      }
      push({ severity: 'error', file: line ? sourceAt(i) : null, line, message: match[1].trim() })
      continue
    }

    match = WARNING.exec(text)
    if (match) {
      let message = match[3].trim()
      for (let j = i + 1; j < lines.length; j += 1) {
        const next = lines[j]
        if (!next.trim() || !/^(\s|\()/.test(next)) break
        message += ` ${next.replace(/^\s*\([^)]*\)\s*/, '').trim()}`
        i = j
      }
      message = message.replace(/\s+/g, ' ').trim()
      const where = INPUT_LINE.exec(message)
      const source = match[2] && match[1] !== 'LaTeX' ? `${match[2]}: ` : ''
      push({
        severity: 'warning',
        file: where ? sourceAt(i) : null,
        line: where ? Number(where[1]) : null,
        message: `${source}${message.replace(/\s*on input line \d+\.?/, '')}`
      })
      continue
    }

    match = BADBOX.exec(text)
    if (match && /^(Overfull|Underfull)/.test(text)) {
      const line = match[2] ?? match[3]
      push({ severity: 'badbox', file: line ? sourceAt(i) : null, line: line ? Number(line) : null, message: match[1].trim() })
    }
  }

  if (/^No pages of output\./m.test(log)) {
    push({ severity: 'error', file: null, line: null, message: 'No pages of output.' })
  }
  const order: Record<Issue['severity'], number> = { error: 0, warning: 1, badbox: 2 }
  return issues.sort((a, b) => order[a.severity] - order[b.severity])
}

export function needsRerun(log: string): boolean {
  return /Rerun to get|Label\(s\) may have changed|Please rerun|Package rerunfilecheck Warning|There were undefined references|Citation.*undefined|Table widths have changed/i.test(
    log
  )
}
