// Bidirectional `changes` package & `% REVIEW:` LaTeX markup importer/exporter (F5).
import { createHash } from 'node:crypto'
import type { ReviewAnchor, ReviewSuggestion, ReviewThread } from '../../src/protocol'

function sha256Hex(s: string): string {
  return createHash('sha256').update(s, 'utf8').digest('hex')
}

function contentAddressedId(file: string, macro: string, normalizedContent: string, occIdx: number): string {
  const digest = sha256Hex(`${file}\0${macro}\0${normalizedContent}\0${occIdx}`)
  return `x_${digest.slice(0, 20)}`
}

function readBracedGroup(text: string, openBraceIdx: number): { content: string; nextIdx: number } | null {
  if (text[openBraceIdx] !== '{') return null
  let depth = 0
  for (let i = openBraceIdx; i < text.length; i += 1) {
    const ch = text[i]
    if (ch === '\\') {
      i += 1
      continue
    }
    if (ch === '{') depth += 1
    else if (ch === '}') {
      depth -= 1
      if (depth === 0) {
        return { content: text.slice(openBraceIdx + 1, i), nextIdx: i + 1 }
      }
    }
  }
  return null
}

function skipWsAndOptionalBracket(text: string, idx: number): { opt: string; nextIdx: number } {
  let i = idx
  while (i < text.length && /\s/.test(text[i])) i += 1
  let opt = ''
  if (text[i] === '[') {
    let bracketDepth = 0
    let braceDepth = 0
    for (let j = i; j < text.length; j += 1) {
      if (text[j] === '\\') {
        j += 1
        continue
      }
      if (text[j] === '{') braceDepth += 1
      else if (text[j] === '}' && braceDepth > 0) braceDepth -= 1
      else if (braceDepth === 0) {
        if (text[j] === '[') bracketDepth += 1
        else if (text[j] === ']') {
          bracketDepth -= 1
          if (bracketDepth === 0) {
            opt = text.slice(i + 1, j)
            i = j + 1
            while (i < text.length && /\s/.test(text[i])) i += 1
            break
          }
        }
      }
    }
  }
  return { opt, nextIdx: i }
}

function escapeLatexSpecials(raw: string, newlineMode: 'linebreak' | 'space' = 'linebreak'): string {
  const normalized = raw.replace(/\r\n/g, '\n')
  return normalized
    .replace(/[\\{}$&#^_%~]|\n/g, (ch) => {
      switch (ch) {
        case '\\':
          return '\\textbackslash{}'
        case '{':
          return '\\{'
        case '}':
          return '\\}'
        case '$':
          return '\\$'
        case '&':
          return '\\&'
        case '#':
          return '\\#'
        case '^':
          return '\\textasciicircum{}'
        case '_':
          return '\\_'
        case '%':
          return '\\%'
        case '~':
          return '\\textasciitilde{}'
        case '\n':
          return newlineMode === 'linebreak' ? '\\\\{} ' : ' '
        default:
          return ch
      }
    })
    .trim()
}

function unescapeLatexSpecials(tex: string): string {
  return tex.replace(
    /\\textbackslash\{\}|\\textasciicircum\{\}|\\textasciitilde\{\}|\\\\\{\}\s?|\\\\\s?|\\([\{\}\$&#_%])/g,
    (m, esc) => {
      if (m === '\\textbackslash{}') return '\\'
      if (m === '\\textasciicircum{}') return '^'
      if (m === '\\textasciitilde{}') return '~'
      if (m.startsWith('\\\\')) return '\n'
      if (esc) return esc
      return m
    }
  )
}

function parseOpts(opt: string): { author: string; rationale?: string } {
  const idMatch = /(?:^|,)\s*id\s*=\s*([^,\]]+)/i.exec(opt)
  const author = idMatch ? idMatch[1].trim().replace(/^\{|\}$/g, '') : 'Reviewer'
  let rationale: string | undefined
  const cKeyMatch = /(?:^|,)\s*(?:comment|remark)\s*=\s*/i.exec(opt)
  if (cKeyMatch) {
    const valStart = cKeyMatch.index + cKeyMatch[0].length
    if (opt[valStart] === '{') {
      const grp = readBracedGroup(opt, valStart)
      if (grp) rationale = unescapeLatexSpecials(grp.content).trim()
    } else {
      const rest = opt.slice(valStart)
      const comma = rest.indexOf(',')
      const rawVal = (comma === -1 ? rest : rest.slice(0, comma)).trim()
      if (rawVal) rationale = unescapeLatexSpecials(rawVal).trim()
    }
  }
  return { author: author || 'Reviewer', ...(rationale ? { rationale } : {}) }
}

function offsetToLineCol(text: string, offset: number): { line: number; col: number; lineText: string } {
  const before = text.slice(0, offset)
  const lastNl = before.lastIndexOf('\n')
  let line = 1
  for (let i = 0; i < before.length; i += 1) {
    if (before.charCodeAt(i) === 10) line += 1
  }
  const lineStart = lastNl + 1
  const nextNl = text.indexOf('\n', offset)
  const lineEnd = nextNl === -1 ? text.length : nextNl
  return {
    line,
    col: offset - lineStart,
    lineText: text.slice(lineStart, lineEnd)
  }
}

interface Range {
  start: number
  end: number
}

const VERBATIM_ENV_RE = /\\begin\{(verbatim\*?|lstlisting|minted|Verbatim)\}([\s\S]*?)\\end\{\1\}/g

function isUnescapedBackslash(text: string, idx: number): boolean {
  let count = 0
  for (let i = idx - 1; i >= 0 && text.charCodeAt(i) === 92; i -= 1) {
    count += 1
  }
  return count % 2 === 0
}

function matchVerbCommand(text: string, idx: number): number | null {
  if (!text.startsWith('\\verb', idx)) return null
  if (!isUnescapedBackslash(text, idx)) return null
  let delimIdx = idx + 5
  if (text[delimIdx] === '*') {
    delimIdx += 1
  } else if (delimIdx < text.length && /[A-Za-z]/.test(text[delimIdx])) {
    return null
  }
  if (delimIdx >= text.length) return null
  const delim = text[delimIdx]
  if (delim === '\n' || delim === '\r') return null
  const nl = text.indexOf('\n', delimIdx + 1)
  const closeIdx = text.indexOf(delim, delimIdx + 1)
  if (closeIdx === -1) return null
  if (nl !== -1 && closeIdx > nl) return null
  return closeIdx + 1
}

function computeIgnoredRanges(text: string): { codeIgnored: Range[]; verbatimRanges: Range[] } {
  const verbatimRanges: Range[] = []
  const codeIgnored: Range[] = []

  for (const m of text.matchAll(VERBATIM_ENV_RE)) {
    const start = m.index ?? 0
    const end = start + m[0].length
    verbatimRanges.push({ start, end })
    codeIgnored.push({ start, end })
  }

  // Scan \verb<delim>...<delim>, \verb*<delim>...<delim>, and % line comments left-to-right
  let i = 0
  while (i < text.length) {
    const envHit = verbatimRanges.find((r) => i >= r.start && i < r.end)
    if (envHit) {
      i = envHit.end
      continue
    }
    const ch = text[i]
    if (ch === '\\') {
      const verbEnd = matchVerbCommand(text, i)
      if (verbEnd !== null) {
        verbatimRanges.push({ start: i, end: verbEnd })
        codeIgnored.push({ start: i, end: verbEnd })
        i = verbEnd
        continue
      }
      i += 2
      continue
    }
    if (ch === '%') {
      const nl = text.indexOf('\n', i)
      const end = nl === -1 ? text.length : nl
      codeIgnored.push({ start: i, end })
      i = end + 1
      continue
    }
    i += 1
  }

  // \iffalse ... (\else ...)? \fi blocks (only when backslash is unescaped!)
  const ifRe = /\\(iffalse|iftrue|ifx|ifdefined|ifnum|ifdim|else|fi)\b/g
  const stack: Array<{ isFalse: boolean; start: number; inElse: boolean }> = []
  for (const m of text.matchAll(ifRe)) {
    const idx = m.index ?? 0
    if (!isUnescapedBackslash(text, idx)) continue
    if (inRanges(idx, codeIgnored)) continue
    const kw = m[1]
    if (kw === 'iffalse') {
      stack.push({ isFalse: true, start: idx, inElse: false })
    } else if (kw.startsWith('if')) {
      stack.push({ isFalse: false, start: idx, inElse: false })
    } else if (kw === 'else' && stack.length > 0) {
      const top = stack[stack.length - 1]
      if (top.isFalse && !top.inElse) {
        codeIgnored.push({ start: top.start, end: idx + m[0].length })
        top.inElse = true
      }
    } else if (kw === 'fi' && stack.length > 0) {
      const top = stack.pop()!
      if (top.isFalse && !top.inElse) {
        codeIgnored.push({ start: top.start, end: idx + m[0].length })
      }
    }
  }
  for (const unclosed of stack) {
    if (unclosed.isFalse && !unclosed.inElse) {
      codeIgnored.push({ start: unclosed.start, end: text.length })
    }
  }

  return { codeIgnored, verbatimRanges }
}

function inRanges(offset: number, ranges: Range[]): boolean {
  for (const r of ranges) {
    if (offset >= r.start && offset < r.end) return true
  }
  return false
}

export function parseLatexReviewMarkup(
  rawText: string,
  file = 'main.tex'
): { threads: ReviewThread[]; suggestions: ReviewSuggestion[] } {
  const text = rawText.replace(/\r\n/g, '\n')
  const threads: ReviewThread[] = []
  const suggestions: ReviewSuggestion[] = []
  const now = Date.now()
  const { codeIgnored, verbatimRanges } = computeIgnoredRanges(text)
  const occCounter = new Map<string, number>()

  const nextOcc = (macro: string, content: string) => {
    const norm = content.replace(/\r\n/g, '\n').trim()
    const key = `${macro}\0${norm}`
    const idx = occCounter.get(key) ?? 0
    occCounter.set(key, idx + 1)
    return contentAddressedId(file, macro, norm, idx)
  }

  // 1. Parse `changes` package macros: \added, \deleted, \replaced, \comment (1-arg per F5)
  const cmdRe = /\\(added|deleted|replaced|comment)\b/g
  let match: RegExpExecArray | null
  while ((match = cmdRe.exec(text)) !== null) {
    const startOffset = match.index
    if (!isUnescapedBackslash(text, startOffset)) continue
    if (inRanges(startOffset, codeIgnored)) continue

    const cmd = match[1]
    const afterCmd = cmdRe.lastIndex
    const { opt, nextIdx } = skipWsAndOptionalBracket(text, afterCmd)
    const first = readBracedGroup(text, nextIdx)
    if (!first) continue

    let second: { content: string; nextIdx: number } | null = null
    let endOffset = first.nextIdx
    if (cmd === 'replaced') {
      let idx2 = first.nextIdx
      while (idx2 < text.length && /\s/.test(text[idx2])) idx2 += 1
      second = readBracedGroup(text, idx2)
      if (!second) continue
      endOffset = second.nextIdx
    }

    const fullMacro = text.slice(startOffset, endOffset)
    const pos = offsetToLineCol(text, startOffset)
    const { author, rationale: optRationale } = parseOpts(opt)
    const anchor: ReviewAnchor = {
      file,
      line: pos.line,
      startCol: pos.col,
      endCol: pos.col + (fullMacro.includes('\n') ? pos.lineText.length - pos.col : fullMacro.length),
      anchorText: fullMacro,
      beforeText: text.slice(Math.max(0, startOffset - 32), startOffset),
      afterText: text.slice(endOffset, Math.min(text.length, endOffset + 32)),
      originalText: fullMacro
    }

    if (cmd === 'comment') {
      const id = nextOcc('comment', fullMacro)
      const msgId = `r_${sha256Hex(`${id}:root`).slice(0, 16)}`
      threads.push({
        id,
        anchor,
        status: 'open',
        source: 'latex-comment',
        createdAt: now,
        updatedAt: now,
        messages: [
          {
            id: msgId,
            author,
            text: unescapeLatexSpecials(first.content),
            createdAt: now
          }
        ]
      })
    } else {
      const id = nextOcc(cmd, fullMacro)
      const proposedText = cmd === 'added' ? first.content : cmd === 'deleted' ? '' : first.content
      const defaultRationale =
        cmd === 'added'
          ? 'Imported \\added{} change'
          : cmd === 'deleted'
            ? 'Imported \\deleted{} change'
            : `Imported \\replaced{} (was: "${second?.content ?? ''}")`
      suggestions.push({
        id,
        anchor,
        proposedText,
        author,
        rationale: optRationale || defaultRationale,
        status: 'pending',
        source: 'changes-pkg',
        createdAt: now,
        updatedAt: now
      })
    }
  }

  // 2. Parse `% REVIEW[author]: message` or `% REVIEW: message` lines (skipping verbatim & \verb)
  const lines = text.split(/\r?\n/)
  const lineOffsets: number[] = []
  let accOffset = 0
  for (let i = 0; i < lines.length; i += 1) {
    lineOffsets.push(accOffset)
    accOffset += lines[i].length + 1
  }
  for (let i = 0; i < lines.length; i += 1) {
    const lineText = lines[i]
    const curOffset = lineOffsets[i]
    if (inRanges(curOffset, verbatimRanges)) continue

    const rm = /^\s*%\s*REVIEW(?:\[([^\]]+)\])?\s*:\s*(.+)$/.exec(lineText)
    if (!rm) continue
    const author = rm[1]?.trim() || 'Reviewer'
    const msgLines = [rm[2].trimEnd()]
    let endLineIdx = i
    while (endLineIdx + 1 < lines.length && !inRanges(lineOffsets[endLineIdx + 1], verbatimRanges)) {
      const cont = /^\s*%\s*REVIEW:\s{3}(.*)$/.exec(lines[endLineIdx + 1])
      if (!cont) break
      msgLines.push(cont[1])
      endLineIdx += 1
    }
    const messageText = msgLines.join('\n').trim()
    if (!messageText) continue
    const id = nextOcc('REVIEW', `${author}:${messageText}`)
    const msgId = `r_${sha256Hex(`${id}:root`).slice(0, 16)}`
    threads.push({
      id,
      anchor: {
        file,
        line: i + 1,
        startCol: 0,
        endCol: lineText.length,
        anchorText: lineText,
        beforeText: lines[i - 1] ?? '',
        afterText: lines[endLineIdx + 1] ?? '',
        originalText: lineText
      },
      status: 'open',
      source: 'latex-comment',
      createdAt: now,
      updatedAt: now,
      messages: [
        {
          id: msgId,
          author,
          text: messageText,
          createdAt: now
        }
      ]
    })
    i = endLineIdx
  }

  return { threads, suggestions }
}

// ------------------------------------------------------------------ Bidirectional export

function lineColToOffset(text: string, line: number, col: number): number | null {
  const lines = text.split('\n')
  if (line < 1 || line > lines.length) return null
  let offset = 0
  for (let i = 0; i < line - 1; i += 1) {
    offset += lines[i].length + 1
  }
  return offset + Math.min(col, lines[line - 1].length)
}

function locateAnchorRange(text: string, anchor: ReviewAnchor): { start: number; end: number } | null {
  const normalized = text.replace(/\r\n/g, '\n')
  const start = lineColToOffset(normalized, anchor.line, anchor.startCol)
  const len = anchor.anchorText.length
  if (start !== null) {
    if (len === 0) return { start, end: start }
    if (normalized.slice(start, start + len) === anchor.anchorText) {
      return { start, end: start + len }
    }
  }
  if (anchor.anchorText) {
    const combo = `${anchor.beforeText}${anchor.anchorText}${anchor.afterText}`
    if (combo.length > anchor.anchorText.length) {
      const idx = normalized.indexOf(combo)
      if (idx !== -1) {
        const s = idx + anchor.beforeText.length
        return { start: s, end: s + anchor.anchorText.length }
      }
    }
    const first = normalized.indexOf(anchor.anchorText)
    if (first !== -1 && normalized.indexOf(anchor.anchorText, first + 1) === -1) {
      return { start: first, end: first + anchor.anchorText.length }
    }
  }
  return null
}

function computeProtectedRanges(text: string): Array<{ start: number; end: number; reason: string }> {
  const out: Array<{ start: number; end: number; reason: string }> = []
  const addMatch = (re: RegExp, reason: string) => {
    for (const m of text.matchAll(re)) {
      const start = m.index ?? 0
      out.push({ start, end: start + m[0].length, reason })
    }
  }

  addMatch(VERBATIM_ENV_RE, 'verbatim')
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] === '\\') {
      const verbEnd = matchVerbCommand(text, i)
      if (verbEnd !== null) {
        out.push({ start: i, end: verbEnd, reason: 'verbatim' })
        i = verbEnd - 1
      }
    }
  }
  addMatch(/\\begin\{(equation|align|gather|multline|eqnarray|displaymath|math)\*?\}[\s\S]*?\\end\{\1\*?\}/g, 'math_mode')
  addMatch(/\$\$[\s\S]*?\$\$|\\\[[\s\S]*?\\\]|\\\([\s\S]*?\\\)|(?<!\\)\$[^$\n]+\$/g, 'math_mode')
  addMatch(/\\(?:label|ref|eqref|cref|Cref|autoref|cite\w*)\*?\s*(?:\[[^\]]*\]\s*)*\{[^}]*\}/g, 'reference_or_citation')

  const secRe = /\\(?:part|chapter|section|subsection|subsubsection|paragraph)\*?\s*(?:\[[^\]]*\])?\s*\{/g
  for (const m of text.matchAll(secRe)) {
    const open = (m.index ?? 0) + m[0].length - 1
    const grp = readBracedGroup(text, open)
    if (grp) out.push({ start: m.index ?? 0, end: grp.nextIdx, reason: 'section_title' })
  }

  return out
}

function formatReviewCommentLines(author: string, body: string): string {
  const cleanAuthor = author.replace(/[\r\n\]]/g, ' ').trim() || 'Reviewer'
  const lines = body.replace(/\r\n/g, '\n').trim().split('\n')
  if (lines.length === 0 || (lines.length === 1 && !lines[0])) return ''
  const first = `% REVIEW[${cleanAuthor}]: ${lines[0]}\n`
  const rest = lines
    .slice(1)
    .map((ln) => `% REVIEW:   ${ln}\n`)
    .join('')
  return `${first}${rest}`
}

function makeAuthorIdAssigner(): (name: string) => string {
  const byName = new Map<string, string>()
  const usedIds = new Set<string>()
  return (rawName: string) => {
    const cleanName = rawName.trim() || 'Reviewer'
    const existing = byName.get(cleanName)
    if (existing) return existing

    const words = cleanName
      .replace(/[^A-Za-z0-9\s]/g, ' ')
      .trim()
      .split(/\s+/)
      .filter(Boolean)
    let base = words.map((w) => w[0].toUpperCase()).join('').slice(0, 4)
    if (!base) base = 'R'
    let cand = base.slice(0, 8)
    let suffix = 2
    while (usedIds.has(cand)) {
      const s = String(suffix++)
      cand = `${base.slice(0, Math.max(1, 8 - s.length))}${s}`
    }
    usedIds.add(cand)
    byName.set(cleanName, cand)
    return cand
  }
}

export interface ExportMarkupInput {
  files: Array<{ rel: string; text: string; sha256: string }>
  threads: ReviewThread[]
  suggestions: ReviewSuggestion[]
  ids: string[]
  style: 'changes' | 'review-comment'
  ensurePackage?: boolean
}

export interface ExportMarkupResult {
  files: Array<{ rel: string; baseSha256: string; text: string }>
  skipped: Array<{ id: string; reason: string }>
}

export function exportLatexReviewMarkup({
  files,
  threads,
  suggestions,
  ids,
  style,
  ensurePackage = true
}: ExportMarkupInput): ExportMarkupResult {
  const idSet = new Set(ids)
  const fileMap = new Map(files.map((f) => [f.rel.replace(/\\/g, '/'), f]))
  const skipped: Array<{ id: string; reason: string }> = []
  const editsByFile = new Map<string, Array<{ start: number; end: number; replacement: string }>>()
  const authorsByFile = new Map<string, Map<string, string>>() // rel -> (id -> fullName)
  const assignAuthorId = makeAuthorIdAssigner()

  const addEdit = (rel: string, start: number, end: number, replacement: string) => {
    const list = editsByFile.get(rel) ?? []
    list.push({ start, end, replacement })
    editsByFile.set(rel, list)
  }

  const recordAuthor = (rel: string, name: string): string => {
    const id = assignAuthorId(name)
    let map = authorsByFile.get(rel)
    if (!map) {
      map = new Map()
      authorsByFile.set(rel, map)
    }
    map.set(id, name.trim() || 'Reviewer')
    return id
  }

  const normalizedTextCache = new Map<string, { text: string; guarded: Array<{ start: number; end: number; reason: string }> }>()
  const getFileInfo = (rel: string) => {
    let cached = normalizedTextCache.get(rel)
    if (!cached) {
      const f = fileMap.get(rel)
      if (!f) return null
      const norm = f.text.replace(/\r\n/g, '\n')
      cached = { text: norm, guarded: computeProtectedRanges(norm) }
      normalizedTextCache.set(rel, cached)
    }
    return cached
  }

  for (const s of suggestions) {
    if (!idSet.has(s.id)) continue
    if (s.status !== 'pending') {
      skipped.push({ id: s.id, reason: `status_${s.status}` })
      continue
    }
    const rel = s.anchor.file.replace(/\\/g, '/')
    const info = getFileInfo(rel)
    if (!info) {
      skipped.push({ id: s.id, reason: 'file_not_found' })
      continue
    }
    const range = locateAnchorRange(info.text, s.anchor)
    if (!range) {
      skipped.push({ id: s.id, reason: 'drifted' })
      continue
    }
    const guard = info.guarded.find((g) => range.start < g.end && range.end > g.start)
    if (guard) {
      skipped.push({ id: s.id, reason: guard.reason })
      continue
    }

    const orig = s.anchor.originalText || info.text.slice(range.start, range.end)
    if (style === 'review-comment') {
      const lineStart = info.text.lastIndexOf('\n', range.start - 1) + 1
      const summary = s.proposedText
        ? `Suggest replacing "${orig.replace(/\r?\n/g, ' ')}" with "${s.proposedText.replace(/\r?\n/g, ' ')}"`
        : `Suggest deleting "${orig.replace(/\r?\n/g, ' ')}"`
      const block = formatReviewCommentLines(s.author, summary)
      if (block) addEdit(rel, lineStart, lineStart, block)
    } else {
      const aid = recordAuthor(rel, s.author)
      const optParts = [`id=${aid}`]
      if (s.rationale && s.rationale.trim()) {
        optParts.push(`comment={${escapeLatexSpecials(s.rationale, 'linebreak')}}`)
      }
      const optStr = optParts.join(',')
      let macro: string
      if (!orig) {
        macro = `\\added[${optStr}]{${s.proposedText}}`
      } else if (!s.proposedText) {
        macro = `\\deleted[${optStr}]{${orig}}`
      } else {
        macro = `\\replaced[${optStr}]{${s.proposedText}}{${orig}}`
      }
      addEdit(rel, range.start, range.end, macro)
    }
  }

  for (const t of threads) {
    if (!idSet.has(t.id)) continue
    if (t.status === 'drifted') {
      skipped.push({ id: t.id, reason: 'drifted' })
      continue
    }
    const rel = t.anchor.file.replace(/\\/g, '/')
    const info = getFileInfo(rel)
    if (!info) {
      skipped.push({ id: t.id, reason: 'file_not_found' })
      continue
    }
    const range = locateAnchorRange(info.text, t.anchor)
    if (!range) {
      skipped.push({ id: t.id, reason: 'drifted' })
      continue
    }
    const guard = info.guarded.find((g) => range.start < g.end && range.end > g.start)
    if (guard) {
      skipped.push({ id: t.id, reason: guard.reason })
      continue
    }

    const rootMsg = t.messages[0]
    if (!rootMsg) continue

    if (style === 'review-comment') {
      const repliesStr = t.messages
        .slice(1)
        .map((m) => ` — ${m.author}: ${m.text.trim()}`)
        .join('')
      const fullText = `${rootMsg.text.trim()}${repliesStr}`
      const lineStart = info.text.lastIndexOf('\n', range.start - 1) + 1
      const block = formatReviewCommentLines(rootMsg.author, fullText)
      if (block) addEdit(rel, lineStart, lineStart, block)
    } else {
      const repliesStr = t.messages
        .slice(1)
        .map((m) => ` — ${escapeLatexSpecials(m.author, 'space')}: ${escapeLatexSpecials(m.text, 'linebreak')}`)
        .join('')
      const fullText = `${escapeLatexSpecials(rootMsg.text, 'linebreak')}${repliesStr}`
      const aid = recordAuthor(rel, rootMsg.author)
      const macro = `\\comment[id=${aid}]{${fullText}}`
      addEdit(rel, range.end, range.end, macro)
    }
  }

  const outFiles: ExportMarkupResult['files'] = []

  // Collect all authors for preamble injection into the file with \documentclass (if any)
  const allAuthors = new Map<string, string>()
  for (const map of authorsByFile.values()) {
    for (const [aid, fullName] of map) allAuthors.set(aid, fullName)
  }

  for (const f of files) {
    const rel = f.rel.replace(/\\/g, '/')
    const edits = editsByFile.get(rel) ?? []
    let text = f.text.replace(/\r\n/g, '\n')
    let modified = edits.length > 0

    if (edits.length > 0) {
      // Sort descending so earlier offsets are unaffected; skip overlapping edits
      edits.sort((a, b) => b.start - a.start || b.end - a.end)
      let prevStart = Infinity
      for (const e of edits) {
        if (e.end > prevStart) continue
        text = text.slice(0, e.start) + e.replacement + text.slice(e.end)
        prevStart = e.start
      }
    }

    if (style === 'changes' && ensurePackage && allAuthors.size > 0 && /\\documentclass\b/.test(text)) {
      const hasChangesPkg = /\\(?:usepackage|RequirePackage)\s*(?:\[[^\]]*\])?\s*\{[^}]*\bchanges\b[^}]*\}/.test(text)
      if (!hasChangesPkg) {
        text = text.replace(
          /(\\documentclass(?:\s*\[[^\]]*\])?\s*\{[^}]+\}[^\n]*\n?)/,
          '$1\\usepackage{changes}\n'
        )
        modified = true
      }

      const defsToAdd: string[] = []
      for (const [aid, fullName] of allAuthors) {
        const already = new RegExp(`\\\\definechangesauthor(?:\\s*\\[[^\\]]*\\])?\\s*\\{${aid}\\}`).test(text)
        if (!already) {
          defsToAdd.push(`\\definechangesauthor[name={${escapeLatexSpecials(fullName, 'space')}}]{${aid}}`)
        }
      }
      if (defsToAdd.length > 0) {
        const block = `${defsToAdd.join('\n')}\n`
        if (/\\usepackage(?:\s*\[[^\]]*\])?\s*\{[^}]*\bchanges\b[^}]*\}[^\n]*\n?/.test(text)) {
          text = text.replace(
            /(\\usepackage(?:\s*\[[^\]]*\])?\s*\{[^}]*\bchanges\b[^}]*\}[^\n]*\n?)/,
            `$1${block}`
          )
        } else {
          text = text.replace(
            /(\\documentclass(?:\s*\[[^\]]*\])?\s*\{[^}]+\}[^\n]*\n?)/,
            `$1${block}`
          )
        }
        modified = true
      }
    }

    if (modified) {
      outFiles.push({
        rel,
        baseSha256: f.sha256,
        text
      })
    }
  }

  return { files: outFiles, skipped }
}
