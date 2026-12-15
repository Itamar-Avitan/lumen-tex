export type CitationIdentifierKind = 'doi' | 'arxiv' | 'openreview'

export interface CitationIdentifier {
  kind: CitationIdentifierKind
  id: string
  raw: string
}

const DOI_BARE_RE = /^(?:doi:\s*)?(10\.\d{4,9}\/[^\s"<>]+)$/i
const DOI_URL_RE = /^https?:\/\/(?:dx\.)?doi\.org\/(10\.\d{4,9}\/[^\s"<>]+)$/i
const ARXIV_BARE_RE = /^(?:arXiv:\s*)?(\d{4}\.\d{4,5}(?:v\d+)?|[a-z-]+(?:\.[A-Z]{2})?\/\d{7}(?:v\d+)?)$/i
const ARXIV_URL_RE =
  /^https?:\/\/(?:www\.)?arxiv\.org\/(?:abs|pdf|html)\/((?:\d{4}\.\d{4,5}|[a-z-]+(?:\.[A-Z]{2})?\/\d{7})(?:v\d+)?)(?:\.pdf)?(?:[?#].*)?$/i
const OPENREVIEW_URL_RE = /^https?:\/\/(?:www\.)?openreview\.net\/(?:forum|pdf)\?(?:[^#\s]*&)?id=([A-Za-z0-9_-]+)/i

function trimIdentifierPunct(raw: string): string {
  let s = raw.trim()
  if ((s.startsWith('<') && s.endsWith('>')) || (s.startsWith('"') && s.endsWith('"'))) {
    s = s.slice(1, -1).trim()
  }
  while (s.length > 0 && /[.,;]$/.test(s)) {
    s = s.slice(0, -1)
  }
  if (s.endsWith(')') && !s.includes('(')) {
    s = s.slice(0, -1)
  }
  return s
}

/** Detects a pasted DOI, arXiv ID/URL, or OpenReview URL. Returns null for multi-line or prose text. */
export function detectCitationIdentifier(text: string): CitationIdentifier | null {
  const trimmed = text.trim()
  if (!trimmed || /[\r\n\s]/.test(trimmed.replace(/^(?:doi|arXiv):\s+/i, '$1:'))) {
    return null
  }
  const cleaned = trimIdentifierPunct(trimmed)

  const doiUrl = DOI_URL_RE.exec(cleaned)
  if (doiUrl) {
    return { kind: 'doi', id: decodeURIComponent(doiUrl[1]), raw: trimmed }
  }
  const doiBare = DOI_BARE_RE.exec(cleaned)
  if (doiBare) {
    return { kind: 'doi', id: doiBare[1], raw: trimmed }
  }

  const arxivUrl = ARXIV_URL_RE.exec(cleaned)
  if (arxivUrl) {
    return { kind: 'arxiv', id: arxivUrl[1], raw: trimmed }
  }
  const arxivBare = ARXIV_BARE_RE.exec(cleaned)
  if (arxivBare) {
    return { kind: 'arxiv', id: arxivBare[1], raw: trimmed }
  }

  const openReview = OPENREVIEW_URL_RE.exec(cleaned)
  if (openReview) {
    return { kind: 'openreview', id: openReview[1], raw: trimmed }
  }

  return null
}

function sanitizeLabelStem(pathStr: string): string {
  const base = pathStr.split(/[\\/]/).pop() ?? 'image'
  const stem = base.replace(/\.[^.]+$/, '')
  const clean = stem.replace(/[^a-zA-Z0-9_-]+/g, '-').replace(/^-+|-+$/g, '')
  return clean || 'figure'
}

/** Wraps one or more image paths in a figure environment with caption and label. */
export function wrapImageAsFigure(
  paths: string | string[],
  options?: { caption?: string; width?: string; labelPrefix?: string }
): string {
  const list = Array.isArray(paths) ? paths : [paths]
  const width = options?.width ?? '0.8\\linewidth'
  const caption = options?.caption ?? ''
  const prefix = options?.labelPrefix ?? 'fig:'
  const stem = sanitizeLabelStem(list[0] ?? 'figure')
  const includes = list
    .map((p) => `  \\includegraphics[width=${width}]{${p}}`)
    .join('\n')
  return [
    '\\begin{figure}[htbp]',
    '  \\centering',
    includes,
    `  \\caption{${caption}}`,
    `  \\label{${prefix}${stem}}`,
    '\\end{figure}'
  ].join('\n')
}

export interface ParsedTable {
  delimiter: '\t' | ','
  rows: string[][]
}

function parseCsvRow(line: string, delimiter: '\t' | ','): string[] {
  if (delimiter === '\t') {
    return line.split('\t').map((c) => c.trim())
  }
  const cells: string[] = []
  let current = ''
  let inQuotes = false
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]
    if (inQuotes) {
      if (ch === '"' && line[i + 1] === '"') {
        current += '"'
        i += 1
      } else if (ch === '"') {
        inQuotes = false
      } else {
        current += ch
      }
    } else if (ch === '"') {
      inQuotes = true
    } else if (ch === ',') {
      cells.push(current.trim())
      current = ''
    } else {
      current += ch
    }
  }
  cells.push(current.trim())
  return cells
}

/** Parses pasted TSV or CSV text when it forms a consistent table (>=2 rows, >=2 cols). */
export function parseDelimitedTable(text: string): ParsedTable | null {
  const rawLines = text
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .filter((l) => l.trim().length > 0)
  if (rawLines.length < 2) return null

  const tryDelimiter = (delimiter: '\t' | ','): ParsedTable | null => {
    const rows = rawLines.map((line) => parseCsvRow(line, delimiter))
    const colCounts = rows.map((r) => r.length)
    const maxCols = Math.max(...colCounts)
    const minCols = Math.min(...colCounts)
    if (maxCols < 2) return null
    if (minCols < 2 && rows.filter((r) => r.length === maxCols).length < 2) return null
    const normalized = rows.map((r) => {
      if (r.length === maxCols) return r
      return [...r, ...new Array(maxCols - r.length).fill('')]
    })
    return { delimiter, rows: normalized }
  }

  const tabCount = rawLines.filter((l) => l.includes('\t')).length
  if (tabCount >= 2) {
    const tsv = tryDelimiter('\t')
    if (tsv) return tsv
  }
  const commaCount = rawLines.filter((l) => l.includes(',')).length
  if (commaCount >= 2) {
    return tryDelimiter(',')
  }
  return null
}

export function isTabularPaste(text: string): boolean {
  return parseDelimitedTable(text) !== null
}

const NUMERIC_CELL_RE = /^[+-]?(?:\d+(?:,\d{3})*(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?%?$/

function parseNumericValue(cell: string): number | null {
  const trimmed = cell.trim()
  if (!NUMERIC_CELL_RE.test(trimmed)) return null
  const clean = trimmed.replace(/,/g, '').replace(/%$/, '')
  const num = Number(clean)
  return Number.isFinite(num) ? num : null
}

const LATEX_ESCAPE_MAP: Record<string, string> = {
  '\\': '\\textbackslash{}',
  '&': '\\&',
  '%': '\\%',
  '$': '\\$',
  '#': '\\#',
  '_': '\\_',
  '{': '\\{',
  '}': '\\}',
  '~': '\\textasciitilde{}',
  '^': '\\textasciicircum{}'
}

export function escapeLatexCell(text: string): string {
  return text.replace(/[\\&%$#_{}~^]/g, (ch) => LATEX_ESCAPE_MAP[ch] ?? ch)
}

export interface TabularOptions {
  useSiunitx?: boolean
  boldBest?: 'max' | 'min' | 'none'
  caption?: string
  label?: string
  includeTableEnv?: boolean
}

/** Converts TSV/CSV text into a booktabs LaTeX table (optionally using siunitx S columns and bolding best values). */
export function tabularToLatex(text: string, options: TabularOptions = {}): string | null {
  const parsed = parseDelimitedTable(text)
  if (!parsed) return null

  const { rows } = parsed
  const colCount = rows[0].length
  const firstRowNumericCount = rows[0].filter((c) => parseNumericValue(c) !== null).length
  const hasHeader = rows.length >= 2 && firstRowNumericCount < Math.ceil(colCount / 2)
  const dataStart = hasHeader ? 1 : 0
  const dataRows = rows.slice(dataStart)

  const isNumericCol = new Array<boolean>(colCount).fill(false)
  for (let c = 0; c < colCount; c += 1) {
    const nonEmpty = dataRows.map((r) => r[c].trim()).filter((v) => v.length > 0)
    if (nonEmpty.length > 0 && nonEmpty.every((v) => parseNumericValue(v) !== null)) {
      isNumericCol[c] = true
    }
  }

  const boldMode = options.boldBest ?? 'none'
  const bestPerCol = new Array<number | null>(colCount).fill(null)
  if (boldMode !== 'none') {
    for (let c = 0; c < colCount; c += 1) {
      if (!isNumericCol[c]) continue
      const vals = dataRows
        .map((r) => parseNumericValue(r[c]))
        .filter((v): v is number => v !== null)
      if (vals.length < 2) continue
      bestPerCol[c] = boldMode === 'max' ? Math.max(...vals) : Math.min(...vals)
    }
  }

  const colSpec = isNumericCol
    .map((num) => (num ? (options.useSiunitx ? 'S' : 'r') : 'l'))
    .join('')

  const formatRow = (row: string[], isHeaderRow: boolean): string => {
    const cells = row.map((cell, c) => {
      const escaped = escapeLatexCell(cell)
      if (isHeaderRow && options.useSiunitx && isNumericCol[c]) {
        return `{${escaped}}`
      }
      if (!isHeaderRow && boldMode !== 'none' && bestPerCol[c] !== null) {
        const val = parseNumericValue(cell)
        if (val !== null && val === bestPerCol[c]) {
          return `\\textbf{${escaped}}`
        }
      }
      return escaped
    })
    return `    ${cells.join(' & ')} \\\\`
  }

  const lines: string[] = []
  const includeFloat = options.includeTableEnv !== false
  if (includeFloat) {
    lines.push('\\begin{table}[htbp]', '  \\centering')
    if (options.caption !== undefined) {
      lines.push(`  \\caption{${options.caption}}`)
    }
    if (options.label !== undefined) {
      lines.push(`  \\label{${options.label}}`)
    }
  }

  const indent = includeFloat ? '  ' : ''
  lines.push(`${indent}\\begin{tabular}{${colSpec}}`)
  lines.push(`${indent}  \\toprule`)
  if (hasHeader) {
    lines.push(`${includeFloat ? '' : ''}${formatRow(rows[0], true).replace(/^    /, `${indent}  `)}`)
    lines.push(`${indent}  \\midrule`)
  }
  for (const row of dataRows) {
    lines.push(formatRow(row, false).replace(/^    /, `${indent}  `))
  }
  lines.push(`${indent}  \\bottomrule`)
  lines.push(`${indent}\\end{tabular}`)

  if (includeFloat) {
    if (options.caption === undefined) {
      lines.push('  \\caption{}')
    }
    if (options.label === undefined) {
      lines.push('  \\label{tab:results}')
    }
    lines.push('\\end{table}')
  }

  return lines.join('\n')
}

/** Computes an edit that adds `\usepackage{booktabs}` to the preamble if not already loaded. */
export function addBooktabsPackage(docText: string): { from: number; to: number; insert: string } | null {
  if (/\\usepackage(?:\[[^\]]*\])?\{[^}]*\bbooktabs\b[^}]*\}/.test(docText)) {
    return null
  }
  const usepkgMatches = [...docText.matchAll(/^[^\n%]*\\usepackage(?:\[[^\]]*\])?\{[^}]+\}[^\n]*/gm)]
  if (usepkgMatches.length > 0) {
    const last = usepkgMatches[usepkgMatches.length - 1]
    const at = (last.index ?? 0) + last[0].length
    return { from: at, to: at, insert: '\n\\usepackage{booktabs}' }
  }
  const docClassMatch = /^[^\n%]*\\documentclass(?:\[[^\]]*\])?\{[^}]+\}[^\n]*/m.exec(docText)
  if (docClassMatch) {
    const at = docClassMatch.index + docClassMatch[0].length
    return { from: at, to: at, insert: '\n\\usepackage{booktabs}' }
  }
  return { from: 0, to: 0, insert: '\\usepackage{booktabs}\n' }
}

const ALREADY_LATEX_RE = /\\(?:begin|end|section|subsection|textbf|textit|texttt|cite|ref|usepackage)\b/

export function isMarkdownPaste(text: string): boolean {
  const trimmed = text.trim()
  if (!trimmed || ALREADY_LATEX_RE.test(trimmed)) return false
  if (isPlainUrl(trimmed)) return false
  if (detectCitationIdentifier(trimmed)) return false

  const patterns = [
    /^#{1,4}\s+\S/m,
    /\*\*[^*\n]+\*\*/,
    /__[^_\n]+__/,
    /(?:^|\s)\*[^*\n\s][^*\n]*\*(?=\s|$|[.,;:!?])/m,
    /`[^`\n]+`/,
    /```[\s\S]*?```/,
    /\[[^\]\n]+\]\(https?:\/\/[^\s)]+\)/,
    /^\s*[-*+]\s+\S/m,
    /^\s*\d+\.\s+\S/m,
    /^\s*>\s+\S/m
  ]
  return patterns.some((re) => re.test(trimmed))
}

function convertInlineMarkdown(line: string): string {
  const placeholders: string[] = []
  const stash = (value: string): string => {
    const idx = placeholders.length
    placeholders.push(value)
    return `\u0000MD${idx}\u0000`
  }

  // 1. Protect inline code spans first
  let out = line.replace(/`([^`\n]+)`/g, (_m, code: string) => {
    return stash(`\\texttt{${escapeLatexCell(code)}}`)
  })

  // 2. Protect backslash-escaped Markdown punctuation (e.g. \[ \], \*, \_) before links/emphasis
  out = out.replace(/\\([\\[\]*_`])/g, (_m, ch: string) => stash(ch))

  // 3. Protect [text](url) links before bold/italic so underscores in URLs stay untouched
  out = out.replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g, (_m, label: string, url: string) => {
    const formattedLabel = convertInlineEmphasis(label)
    return stash(`\\href{${url}}{${formattedLabel}}`)
  })

  // 4. Bold & italic on remaining prose
  out = convertInlineEmphasis(out)

  // 5. Restore all stashed placeholders
  out = out.replace(/\u0000MD(\d+)\u0000/g, (_m, idx: string) => placeholders[Number(idx)] ?? '')
  return out
}

function convertInlineEmphasis(text: string): string {
  let out = text
  out = out.replace(/\*\*([^*\n]+)\*\*/g, '\\textbf{$1}')
  out = out.replace(/__([^_\n]+)__/g, '\\textbf{$1}')
  out = out.replace(/(^|[\s(])\*([^*\n]+)\*(?=[\s).,;:!?]|$)/g, '$1\\textit{$2}')
  return out
}

/** Converts common Markdown (headings, bold, italic, code, links, lists, quotes) to LaTeX. */
export function markdownToLatex(text: string): string {
  const lines = text.replace(/\r\n?/g, '\n').split('\n')
  const out: string[] = []
  let listMode: 'itemize' | 'enumerate' | null = null
  let inQuote = false
  let inCodeBlock = false
  let openFenceLen = 0

  const closeList = () => {
    if (listMode) {
      out.push(`\\end{${listMode}}`)
      listMode = null
    }
  }
  const closeQuote = () => {
    if (inQuote) {
      out.push('\\end{quote}')
      inQuote = false
    }
  }

  for (const rawLine of lines) {
    if (inCodeBlock) {
      const closeFence = /^\s*(`{3,})\s*$/.exec(rawLine)
      if (closeFence && closeFence[1].length >= openFenceLen) {
        out.push('\\end{verbatim}')
        inCodeBlock = false
        openFenceLen = 0
      } else {
        out.push(rawLine)
      }
      continue
    }

    const openFence = /^\s*(`{3,})[^`]*$/.exec(rawLine)
    if (openFence) {
      closeList()
      closeQuote()
      openFenceLen = openFence[1].length
      inCodeBlock = true
      out.push('\\begin{verbatim}')
      continue
    }

    const heading = /^(#{1,4})\s+(.+?)\s*$/.exec(rawLine)
    if (heading) {
      closeList()
      closeQuote()
      const level = heading[1].length
      const cmd =
        level === 1 ? 'section' : level === 2 ? 'subsection' : level === 3 ? 'subsubsection' : 'paragraph'
      out.push(`\\${cmd}{${convertInlineMarkdown(heading[2])}}`)
      continue
    }

    const ul = /^\s*[-*+]\s+(.+)$/.exec(rawLine)
    if (ul) {
      closeQuote()
      if (listMode !== 'itemize') {
        closeList()
        out.push('\\begin{itemize}')
        listMode = 'itemize'
      }
      out.push(`  \\item ${convertInlineMarkdown(ul[1])}`)
      continue
    }

    const ol = /^\s*\d+\.\s+(.+)$/.exec(rawLine)
    if (ol) {
      closeQuote()
      if (listMode !== 'enumerate') {
        closeList()
        out.push('\\begin{enumerate}')
        listMode = 'enumerate'
      }
      out.push(`  \\item ${convertInlineMarkdown(ol[1])}`)
      continue
    }

    const quote = /^\s*>\s?(.*)$/.exec(rawLine)
    if (quote) {
      closeList()
      if (!inQuote) {
        out.push('\\begin{quote}')
        inQuote = true
      }
      out.push(convertInlineMarkdown(quote[1]))
      continue
    }

    if (rawLine.trim() === '') {
      closeList()
      closeQuote()
      out.push('')
      continue
    }

    closeList()
    closeQuote()
    out.push(convertInlineMarkdown(rawLine))
  }

  if (inCodeBlock) out.push('\\end{verbatim}')
  closeList()
  closeQuote()
  return out.join('\n')
}

const PLAIN_URL_RE = /^https?:\/\/[^\s<>"]+$/i

export function isPlainUrl(text: string): boolean {
  return PLAIN_URL_RE.test(text.trim())
}

export function wrapUrlAsLatex(url: string, linkText?: string): string {
  const clean = url.trim()
  if (linkText !== undefined) {
    return `\\href{${clean}}{${linkText}}`
  }
  return `\\url{${clean}}`
}

export type SmartPasteMatch =
  | { kind: 'citation'; identifier: CitationIdentifier }
  | { kind: 'table'; latex: string; hasBooktabs: boolean }
  | { kind: 'markdown'; latex: string }
  | { kind: 'url'; urlLatex: string; hrefLatex: string }

/** Classifies pasted text and returns the best smart-paste candidate, or null if plain text. */
export function detectSmartPaste(text: string, packages: readonly string[] = []): SmartPasteMatch | null {
  const identifier = detectCitationIdentifier(text)
  if (identifier) {
    return { kind: 'citation', identifier }
  }

  const useSiunitx = packages.includes('siunitx')
  const hasBooktabs = packages.includes('booktabs')
  const tableLatex = tabularToLatex(text, { useSiunitx })
  if (tableLatex) {
    return { kind: 'table', latex: tableLatex, hasBooktabs }
  }

  if (isMarkdownPaste(text)) {
    const latex = markdownToLatex(text)
    if (latex !== text) {
      return { kind: 'markdown', latex }
    }
  }

  if (isPlainUrl(text)) {
    const clean = text.trim()
    return {
      kind: 'url',
      urlLatex: wrapUrlAsLatex(clean),
      hrefLatex: wrapUrlAsLatex(clean, 'link')
    }
  }

  return null
}
