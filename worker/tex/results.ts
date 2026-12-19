// Live Results Bridge (#14): parse `% !LUMEN results = <relPath>` (JSON/CSV/TSV)
// and emit virtual `lumen-results.tex` defining `\res{key}` into `virtualOverlays`.
import type { LiveResultsData } from '../../src/protocol'
import { isSensitiveRelPath, relativeSegments } from './paths'

export const VIRTUAL_RESULTS_FILENAME = 'lumen-results.tex'
const MAGIC_RESULTS_RE = /^\s*%\s*!\s*LUMEN\s+results\s*=\s*(.+?)\s*$/im

export interface ResultsBridgeOutput {
  data: LiveResultsData
  virtualRel: string
  virtualTex: string
}

export function parseResultsMagicComment(mainTexText: string): string | null {
  if (typeof mainTexText !== 'string') return null
  const match = MAGIC_RESULTS_RE.exec(mainTexText)
  if (!match) return null
  let raw = match[1].trim()
  if ((raw.startsWith('"') && raw.endsWith('"')) || (raw.startsWith("'") && raw.endsWith("'"))) {
    raw = raw.slice(1, -1).trim()
  }
  const segs = relativeSegments(raw)
  if (!segs || segs.length === 0) return null
  const rel = segs.join('/')
  if (isSensitiveRelPath(rel)) return null
  return rel
}

function flattenJsonValue(
  value: unknown,
  prefix: string,
  out: Array<{ key: string; value: string }>,
  depth = 0
): void {
  if (depth > 12 || out.length >= 5000) return
  if (value === null || value === undefined) return
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    if (prefix) out.push({ key: prefix, value: String(value) })
    return
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      const nextKey = prefix ? `${prefix}.${i}` : String(i)
      flattenJsonValue(value[i], nextKey, out, depth + 1)
    }
    return
  }
  if (typeof value === 'object') {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      const cleanKey = k.trim()
      if (!cleanKey) continue
      const nextKey = prefix ? `${prefix}.${cleanKey}` : cleanKey
      flattenJsonValue(v, nextKey, out, depth + 1)
    }
  }
}

function parseDelimitedRows(content: string, delimiter: ',' | '\t'): string[][] {
  const rows: string[][] = []
  let row: string[] = []
  let cell = ''
  let inQuotes = false
  for (let i = 0; i < content.length; i += 1) {
    const ch = content[i]
    if (inQuotes) {
      if (ch === '"') {
        if (content[i + 1] === '"') {
          cell += '"'
          i += 1
        } else {
          inQuotes = false
        }
      } else {
        cell += ch
      }
      continue
    }
    if (ch === '"' && cell === '') {
      inQuotes = true
    } else if (ch === delimiter) {
      row.push(cell.trim())
      cell = ''
    } else if (ch === '\r') {
      if (content[i + 1] === '\n') i += 1
      row.push(cell.trim())
      if (row.some((c) => c !== '')) rows.push(row)
      row = []
      cell = ''
    } else if (ch === '\n') {
      row.push(cell.trim())
      if (row.some((c) => c !== '')) rows.push(row)
      row = []
      cell = ''
    } else {
      cell += ch
    }
  }
  row.push(cell.trim())
  if (row.some((c) => c !== '')) rows.push(row)
  return rows
}

export function parseResultsFile(relPath: string, content: string): Array<{ key: string; value: string }> {
  const trimmed = content.trim()
  if (!trimmed) return []
  const lower = relPath.toLowerCase()

  if (lower.endsWith('.json') || (!lower.endsWith('.csv') && !lower.endsWith('.tsv') && (trimmed.startsWith('{') || trimmed.startsWith('[')))) {
    try {
      const parsed = JSON.parse(trimmed) as unknown
      const entries: Array<{ key: string; value: string }> = []
      if (Array.isArray(parsed)) {
        // Support array of { key, value } objects as well as general arrays
        const allKeyVal = parsed.every(
          (item) => item && typeof item === 'object' && !Array.isArray(item) && 'key' in item && 'value' in item
        )
        if (allKeyVal) {
          for (const item of parsed as Array<{ key: unknown; value: unknown }>) {
            const k = String(item.key ?? '').trim()
            if (k && item.value !== null && item.value !== undefined) {
              entries.push({ key: k, value: String(item.value) })
            }
          }
          return entries
        }
      }
      flattenJsonValue(parsed, '', entries)
      return entries
    } catch {
      return []
    }
  }

  // CSV or TSV
  const firstLine = trimmed.split(/\r?\n/, 1)[0] ?? ''
  const delimiter: ',' | '\t' = lower.endsWith('.tsv') || (!lower.endsWith('.csv') && firstLine.includes('\t')) ? '\t' : ','
  const rows = parseDelimitedRows(trimmed, delimiter)
  if (rows.length === 0) return []

  const entries: Array<{ key: string; value: string }> = []
  const header = rows[0]

  // Case A: 2-column key,value (with or without explicit header)
  if (header.length === 2) {
    const h0 = header[0].toLowerCase()
    const h1 = header[1].toLowerCase()
    const hasKeyValHeader =
      (h0 === 'key' || h0 === 'name' || h0 === 'metric') &&
      (h1 === 'value' || h1 === 'val' || h1 === 'score' || h1 === 'result')
    const startIdx = hasKeyValHeader ? 1 : 0
    for (let i = startIdx; i < rows.length; i += 1) {
      const k = rows[i][0]?.trim()
      const v = rows[i][1]?.trim() ?? ''
      if (k) entries.push({ key: k, value: v })
    }
    return entries
  }

  // Case B: Multi-column table (row 0 = column headers, col 0 = row key)
  if (rows.length >= 2 && header.length >= 3) {
    for (let r = 1; r < rows.length; r += 1) {
      const row = rows[r]
      const rowKey = row[0]?.trim() || `row${r}`
      for (let c = 1; c < header.length; c += 1) {
        const colKey = header[c]?.trim() || `col${c}`
        const val = row[c]?.trim()
        if (val !== undefined && val !== '') {
          entries.push({ key: `${rowKey}.${colKey}`, value: val })
        }
      }
    }
    return entries
  }

  return entries
}

const LATEX_ESCAPE_MAP: Record<string, string> = {
  '\\': '\\textbackslash{}',
  '%': '\\%',
  '&': '\\&',
  '#': '\\#',
  '$': '\\$',
  '_': '\\_',
  '{': '\\{',
  '}': '\\}',
  '~': '\\textasciitilde{}',
  '^': '\\textasciicircum{}'
}

function escapeLatexText(value: string): string {
  return value.replace(/[\\{}%&#$_~^]/g, (ch) => LATEX_ESCAPE_MAP[ch] ?? ch)
}

function sanitizeTexKey(key: string): string {
  return key.replace(/[\\{}%#$~^\r\n]/g, '')
}

export function generateResultsTex(
  entries: ReadonlyArray<{ key: string; value: string }>,
  sourceFile: string
): string {
  const safeSource = sourceFile.replace(/[\r\n%]/g, ' ')
  const lines = [
    `% Auto-generated by Lumen TeX Live Results Bridge from ${safeSource}`,
    '\\makeatletter',
    '\\providecommand{\\res}[1]{%',
    '  \\@ifundefined{lumen@res@\\detokenize{#1}}{\\textbf{??\\detokenize{#1}??}}{\\@nameuse{lumen@res@\\detokenize{#1}}}%',
    '}'
  ]
  for (const entry of entries) {
    const safeKey = sanitizeTexKey(entry.key)
    if (!safeKey) continue
    const keyToken = /[&_]/.test(safeKey) ? `\\detokenize{${safeKey}}` : safeKey
    lines.push(`\\@namedef{lumen@res@${keyToken}}{${escapeLatexText(entry.value)}}`)
  }
  lines.push('\\makeatother', '')
  return lines.join('\n')
}

export async function buildResultsBridge({
  mainTexText,
  readFileWithStat,
  lastCompiledAt
}: {
  mainTexText: string
  readFileWithStat: (relPath: string) => Promise<{ text: string; mtimeMs: number } | null>
  lastCompiledAt?: number | null
}): Promise<ResultsBridgeOutput | null> {
  const sourceFile = parseResultsMagicComment(mainTexText)
  if (!sourceFile) return null

  const loaded = await readFileWithStat(sourceFile).catch(() => null)
  if (!loaded) {
    const data: LiveResultsData = {
      sourceFile,
      updatedAt: 0,
      stale: true,
      entries: []
    }
    return {
      data,
      virtualRel: VIRTUAL_RESULTS_FILENAME,
      virtualTex: generateResultsTex([], sourceFile)
    }
  }

  const entries = parseResultsFile(sourceFile, loaded.text)
  const stale = typeof lastCompiledAt === 'number' && lastCompiledAt > 0 ? loaded.mtimeMs > lastCompiledAt : false
  const data: LiveResultsData = {
    sourceFile,
    updatedAt: loaded.mtimeMs,
    stale,
    entries
  }

  return {
    data,
    virtualRel: VIRTUAL_RESULTS_FILENAME,
    virtualTex: generateResultsTex(entries, sourceFile)
  }
}
