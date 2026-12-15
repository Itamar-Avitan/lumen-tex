// SPDX-License-Identifier: MIT
// Portions derived from shakedm100/orca-latex-preview (MIT, © 2026 Shaked M.); modified for Lumen TeX.
import { readdir, readFile } from 'node:fs/promises'
import * as path from 'node:path'
import type { BeamerNoteEntry, CitationEntry, LabelEntry, OutlineEntry, ProjectData, VenueBudgetConfig } from '../../src/protocol'

const SECTION_LEVELS: Record<string, number> = { part: 0, chapter: 1, section: 2, subsection: 3, subsubsection: 4, paragraph: 5 }
const SECTION = /\\(part|chapter|section|subsection|subsubsection|paragraph)\*?\s*(?:\[[^\]]*\])?\s*\{/g
const INCLUDE = /\\(input|include|subfile|InputIfFileExists)\s*\{([^}]+)\}/g
const IMPORT = /\\(?:sub)?import\s*\{([^}]*)\}\s*\{([^}]+)\}/g
const LABEL = /\\label\s*\{([^}]+)\}/g
const NEWCOMMAND = /\\(?:new|renew|provide)command\*?\s*\{?\s*\\([A-Za-z@]+)\s*\}?\s*(?:\[(\d)\])?/g
const DEF = /\\(?:def|gdef|edef|let)\s*\\([A-Za-z@]+)/g
const MATHOP = /\\DeclareMathOperator\*?\s*\{\s*\\([A-Za-z]+)\s*\}/g
const NEWENV = /\\(?:new|renew)environment\s*\{([^}]+)\}\s*(?:\[(\d)\])?/g
const NEWTHEOREM = /\\newtheorem\*?\s*\{([^}]+)\}/g
const BIBLIOGRAPHY = /\\bibliography\s*\{([^}]+)\}/g
const ADDBIB = /\\addbibresource\s*(?:\[[^\]]*\])?\s*\{([^}]+)\}/g
const BIBITEM = /\\bibitem\s*(?:\[[^\]]*\])?\s*\{([^}]+)\}/g
const USEPACKAGE = /\\(?:usepackage|RequirePackage)\s*(?:\[[^\]]*\])?\s*\{([^}]+)\}/g
const DOCCLASS = /\\documentclass\s*(?:\[([^\]]*)\])?\s*\{([^}]+)\}/
const MAGIC_BUDGET = /^\s*%\s*!\s*LUMEN\s+budget\s*=\s*(\d+(?:\.\d+)?)\s*(pages?|pp|p|words?|w)\b/im
const BODY_END = /\\bibliography\s*\{|\\printbibliography\b|\\begin\s*\{thebibliography\}|\\appendix\b|\\begin\s*\{appendices\}|\\(?:part|chapter|section)\*?\s*(?:\[[^\]]*\])?\s*\{\s*(?:References|Bibliography)\s*\}/
const AUTHOR_CMD = /\\author\s*(?:\[[^\]]*\])?\s*\{/g
const THANKS_RE = /\\thanks\b|\\begin\s*\{acks?(?:nowledgements?)?\}|\\acks?\b|\\(?:section|paragraph)\*?\s*\{\s*Acknowledg(?:e)?ments?\s*\}/i
const ABSTRACT_RE = /\\begin\s*\{abstract\}([\s\S]*?)\\end\s*\{abstract\}/g
const FRAME_RE = /\\begin\s*\{frame\}|\\frame(?:\s*\[[^\]]*\])?\s*\{/g
const NOTE_RE = /\\note(?:\s*\[[^\]]*\])?\s*\{/g
const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.pdf', '.eps', '.svg', '.gif', '.tif', '.tiff'])
const MAX_FILES = 200
const MAX_LIST = 3000

const VENUE_BUDGET_SEED: Record<string, Omit<VenueBudgetConfig, 'source'>> = {
  icml2027: { venue: 'ICML', unit: 'pages', limit: 8, cameraReadyBonus: 1 },
  icml2026: { venue: 'ICML', unit: 'pages', limit: 8, cameraReadyBonus: 1 },
  icml2025: { venue: 'ICML', unit: 'pages', limit: 8, cameraReadyBonus: 1 },
  icml2024: { venue: 'ICML', unit: 'pages', limit: 8, cameraReadyBonus: 1 },
  icml: { venue: 'ICML', unit: 'pages', limit: 8, cameraReadyBonus: 1 },
  neurips_2026: { venue: 'NeurIPS', unit: 'pages', limit: 9 },
  neurips_2025: { venue: 'NeurIPS', unit: 'pages', limit: 9 },
  neurips_2024: { venue: 'NeurIPS', unit: 'pages', limit: 9 },
  neurips: { venue: 'NeurIPS', unit: 'pages', limit: 9 },
  iclr2026_conference: { venue: 'ICLR', unit: 'pages', limit: 9 },
  iclr2025_conference: { venue: 'ICLR', unit: 'pages', limit: 9 },
  iclr2024_conference: { venue: 'ICLR', unit: 'pages', limit: 9 },
  iclr: { venue: 'ICLR', unit: 'pages', limit: 9 },
  cvpr: { venue: 'CVPR', unit: 'pages', limit: 8 },
  iccv: { venue: 'ICCV', unit: 'pages', limit: 8 },
  eccv: { venue: 'ECCV', unit: 'pages', limit: 14 },
  acl: { venue: 'ACL', unit: 'pages', limit: 8 },
  acl_latex: { venue: 'ACL', unit: 'pages', limit: 8 },
  emnlp: { venue: 'EMNLP', unit: 'pages', limit: 8 },
  naacl: { venue: 'NAACL', unit: 'pages', limit: 8 },
  eacl: { venue: 'EACL', unit: 'pages', limit: 8 },
  aaai2026: { venue: 'AAAI', unit: 'pages', limit: 7, cameraReadyBonus: 1 },
  aaai2025: { venue: 'AAAI', unit: 'pages', limit: 7, cameraReadyBonus: 1 },
  aaai25: { venue: 'AAAI', unit: 'pages', limit: 7, cameraReadyBonus: 1 },
  aaai24: { venue: 'AAAI', unit: 'pages', limit: 7, cameraReadyBonus: 1 },
  aaai: { venue: 'AAAI', unit: 'pages', limit: 7, cameraReadyBonus: 1 },
  nature: { venue: 'Nature', unit: 'words', limit: 3000, abstractLimit: 150 },
  naturemag: { venue: 'Nature', unit: 'words', limit: 3000, abstractLimit: 150 },
  'revtex4-2': { venue: 'Physical Review', unit: 'words', limit: 3750 },
  'revtex4-1': { venue: 'Physical Review', unit: 'words', limit: 3750 },
  revtex: { venue: 'Physical Review', unit: 'words', limit: 3750 }
}

export function stripComments(text: string): string {
  return text.replace(/(^|[^\\])%.*$/gm, '$1')
}

function groupAt(text: string, open: number): string | null {
  let depth = 0
  for (let i = open; i < text.length; i += 1) {
    const char = text[i]
    if (char === '\\') {
      i += 1
      continue
    }
    if (char === '{') depth += 1
    else if (char === '}') {
      depth -= 1
      if (depth === 0) return text.slice(open + 1, i)
    }
    if (char === '\n' && text[i + 1] === '\n') return null
  }
  return null
}

function plainTitle(title: string): string {
  return title
    .replace(/\\(?:label|index|footnote|cite\w*)\s*\{[^}]*\}/g, '')
    .replace(/\\[a-zA-Z@]+\*?\s*(?:\[[^\]]*\])?/g, '')
    .replace(/[{}]/g, '')
    .replace(/~/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

function lineAt(text: string, index: number): number {
  let line = 1
  for (let i = 0; i < index; i += 1) if (text.charCodeAt(i) === 10) line += 1
  return line
}

function groupAtMultiline(text: string, open: number, maxLen = 8192): string | null {
  let depth = 0
  const limit = Math.min(text.length, open + maxLen)
  for (let i = open; i < limit; i += 1) {
    const char = text[i]
    if (char === '\\') {
      i += 1
      continue
    }
    if (char === '{') depth += 1
    else if (char === '}') {
      depth -= 1
      if (depth === 0) return text.slice(open + 1, i)
    }
  }
  return null
}

function stripNamedMacroWithGroup(text: string, macroRegex: RegExp): string {
  let out = ''
  let last = 0
  for (const m of text.matchAll(macroRegex)) {
    const idx = m.index ?? 0
    if (idx < last) continue
    out += text.slice(last, idx)
    const open = idx + m[0].length - 1
    const content = groupAtMultiline(text, open)
    if (content === null) {
      last = idx + m[0].length
    } else {
      last = open + content.length + 2
    }
  }
  out += text.slice(last)
  return out
}

export function parseAuthorNames(text: string): string[] {
  const names: string[] = []
  const seen = new Set<string>()
  const addName = (raw: string) => {
    const cleaned = raw
      .replace(/\$[^$]*\$/g, ' ')
      .replace(/\\(?:textsuperscript|thanks|footnote|affil|affiliation|email|orcid|inst|corref|fnref|ead)\s*\{[^}]*\}/g, ' ')
      .replace(/\\(?:textbf|textit|emph|textrm|textsf|texttt|underline)\s*\{([^}]*)\}/g, '$1')
      .replace(/\\[a-zA-Z@]+\*?\s*(?:\[[^\]]*\])?/g, ' ')
      .replace(/[{}*~^]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
    if (!cleaned || cleaned.length < 2) return
    if (/^[\d\s.,-]+$/.test(cleaned)) return
    const key = cleaned.toLowerCase()
    if (seen.has(key)) return
    seen.add(key)
    names.push(cleaned)
  }

  for (const match of text.matchAll(AUTHOR_CMD)) {
    const open = (match.index ?? 0) + match[0].length - 1
    const group = groupAtMultiline(text, open)
    if (!group) continue
    let inner = stripNamedMacroWithGroup(
      group,
      /\\(?:thanks|footnote|affil|affiliation|email|orcid|inst|textsuperscript)\s*(?:\[[^\]]*\])?\s*\{/g
    )
    inner = inner
      .replace(/\\and\b/g, '\n')
      .replace(/\\\\\s*(?:\[[^\]]*\])?/g, '\n')
      .replace(/\\(?:IEEEauthorblockN|authorblockN)\s*\{([^}]*)\}/g, '$1')
    inner = stripNamedMacroWithGroup(inner, /\\(?:IEEEauthorblockA|authorblockA)\s*\{/g)
    for (const part of inner.split(/[\n,;]+/)) addName(part)
  }
  return names
}

export function parseVenueBudget(
  rawMainOrTexts: string | string[],
  documentClass: string | null,
  packages: string[]
): VenueBudgetConfig | null {
  const rawList = Array.isArray(rawMainOrTexts) ? rawMainOrTexts : [rawMainOrTexts]

  let classMatch: Omit<VenueBudgetConfig, 'source'> | null = null
  let source: 'class' | 'package' = 'class'
  if (documentClass) {
    const key = documentClass.trim().toLowerCase().replace(/\.cls$/, '')
    if (VENUE_BUDGET_SEED[key]) {
      classMatch = VENUE_BUDGET_SEED[key]
      source = 'class'
    }
  }
  if (!classMatch) {
    for (const pkg of packages) {
      const key = pkg.trim().toLowerCase().replace(/\.sty$/, '')
      if (VENUE_BUDGET_SEED[key]) {
        classMatch = VENUE_BUDGET_SEED[key]
        source = 'package'
        break
      }
    }
  }

  for (const raw of rawList) {
    const magic = MAGIC_BUDGET.exec(raw)
    if (magic) {
      const limit = Number(magic[1])
      if (Number.isFinite(limit) && limit > 0) {
        const unit: 'pages' | 'words' = /^w/i.test(magic[2]) ? 'words' : 'pages'
        return {
          venue: classMatch?.venue ?? 'custom',
          unit,
          limit,
          ...(classMatch?.abstractLimit !== undefined ? { abstractLimit: classMatch.abstractLimit } : {}),
          ...(classMatch?.cameraReadyBonus !== undefined ? { cameraReadyBonus: classMatch.cameraReadyBonus } : {}),
          source: 'magic'
        }
      }
    }
  }

  return classMatch ? { ...classMatch, source } : null
}

const LAYOUT_WRAPPERS = new Set([
  'center',
  'centering',
  'flushleft',
  'flushright',
  'minipage',
  'adjustbox',
  'tabular',
  'tabular*',
  'tabularx',
  'array',
  'footnotesize',
  'small',
  'large',
  'normalsize',
  'sloppypar'
])
const FIGURE_FLOATS = new Set(['figure', 'figure*', 'wrapfigure', 'SCfigure'])

interface EnvSpan {
  name: string
  startIdx: number
  endIdx: number
  startLine: number
  endLine: number
}

function collectEnvSpans(text: string): EnvSpan[] {
  const stack: Array<{ name: string; startIdx: number; startLine: number }> = []
  const spans: EnvSpan[] = []
  for (const m of text.matchAll(/\\(begin|end)\s*\{([^}]+)\}/g)) {
    const kind = m[1]
    const name = m[2].trim()
    const idx = m.index ?? 0
    if (name === 'document') continue
    if (kind === 'begin') {
      stack.push({ name, startIdx: idx, startLine: lineAt(text, idx) })
    } else {
      for (let i = stack.length - 1; i >= 0; i -= 1) {
        if (stack[i].name === name) {
          const opened = stack.splice(i, 1)[0]
          spans.push({
            name,
            startIdx: opened.startIdx,
            endIdx: idx + m[0].length,
            startLine: opened.startLine,
            endLine: lineAt(text, idx)
          })
          break
        }
      }
    }
  }
  const endLine = lineAt(text, text.length)
  for (const unclosed of stack) {
    spans.push({
      name: unclosed.name,
      startIdx: unclosed.startIdx,
      endIdx: text.length,
      startLine: unclosed.startLine,
      endLine
    })
  }
  return spans
}

function cleanCaptionProse(prose: string): string {
  let out = prose.replace(/\\(?:label|index)\s*\{[^}]*\}/g, '')
  for (let pass = 0; pass < 3; pass += 1) {
    const next = out.replace(
      /\\(?:textbf|textit|emph|textrm|textsf|texttt|underline|textsc|textnormal|mbox)\s*\{([^{}]*)\}/g,
      '$1'
    )
    if (next === out) break
    out = next
  }
  return out
    .replace(/\\(?:protect|centering|raggedright|raggedleft|smallskip|medskip|bigskip|newline)\b\s*/g, ' ')
    .replace(/\\(?:cite\w*|ref|eqref|autoref|cref|Cref)\*?\s*(?:\[[^\]]*\])?\s*\{([^}]*)\}/g, '[$1]')
    .replace(/\\\\\s*(?:\[[^\]]*\])?/g, ' ')
    .replace(/~/g, ' ')
    .replace(/\\ /g, ' ')
    .replace(/\\([&%#_])/g, '$1')
    .replace(/[{}]/g, '')
    .replace(/\s+/g, ' ')
}

export function cleanCaptionText(raw: string): string {
  const withoutComments = stripComments(raw)
  const parts: string[] = []
  const mathRe = /\$\$[\s\S]*?\$\$|\$[^$]*\$|\\\([\s\S]*?\\\)|\\\[[\s\S]*?\\\]/g
  let last = 0
  for (const m of withoutComments.matchAll(mathRe)) {
    const idx = m.index ?? 0
    if (idx > last) {
      parts.push(cleanCaptionProse(withoutComments.slice(last, idx)))
    }
    parts.push(m[0].replace(/\s+/g, ' '))
    last = idx + m[0].length
  }
  if (last < withoutComments.length) {
    parts.push(cleanCaptionProse(withoutComments.slice(last)))
  }
  return parts.join('').replace(/\s+/g, ' ').trim()
}

function extractLabelFloatMeta(
  text: string,
  idx: number,
  spans: EnvSpan[]
): Pick<LabelEntry, 'env' | 'envStartLine' | 'envEndLine' | 'caption' | 'graphics'> | null {
  const enclosing = spans
    .filter((s) => s.startIdx <= idx && idx <= s.endIdx)
    .sort((a, b) => b.startIdx - a.startIdx)
  const nonWrappers = enclosing.filter((s) => !LAYOUT_WRAPPERS.has(s.name))
  let chosen = nonWrappers[0] ?? enclosing[0] ?? null
  if (!chosen) return null
  if (chosen.name === 'tikzpicture') {
    const outerFig = nonWrappers.find((s, i) => i > 0 && FIGURE_FLOATS.has(s.name))
    if (outerFig) chosen = outerFig
  }
  const body = text.slice(chosen.startIdx, chosen.endIdx)
  const capMatch = /\\caption\*?\s*(?:\[[^\]]*\])?\s*\{/.exec(body)
  let caption: string | null = null
  if (capMatch) {
    const rawCap = groupAtMultiline(body, capMatch.index + capMatch[0].length - 1)
    if (rawCap !== null) {
      const cleaned = cleanCaptionText(rawCap)
      if (cleaned) caption = cleaned
    }
  }
  const graphics: string[] = []
  const seenGraphics = new Set<string>()
  for (const gm of body.matchAll(/\\(?:includegraphics|includesvg)\s*(?:\[[^\]]*\])?\s*\{([^}]+)\}/g)) {
    const ref = gm[1].trim()
    if (!ref || /#\d/.test(ref) || seenGraphics.has(ref)) continue
    seenGraphics.add(ref)
    graphics.push(ref)
  }
  return {
    env: chosen.name,
    envStartLine: chosen.startLine,
    envEndLine: chosen.endLine,
    caption,
    graphics
  }
}

function resolveTex(base: string, name: string): string {
  const file = path.resolve(base, name.trim())
  return path.extname(file) ? file : `${file}.tex`
}

export async function scanProject(build: {
  root: string
  rootDir: string
  outDir?: string
  overlays: Map<string, string>
  virtualOverlays?: Map<string, string>
}): Promise<ProjectData> {
  const read = async (file: string) =>
    build.overlays.get(file) ?? build.virtualOverlays?.get(file) ?? (await readFile(file, 'utf8').catch(() => null))
  const outline: OutlineEntry[] = []
  const labels: LabelEntry[] = []
  const commands = new Map<string, { name: string; args: number; file: string }>()
  const environments = new Map<string, { name: string; args: number }>()
  const packages = new Set<string>()
  const bibFiles = new Set<string>()
  const visited = new Set<string>()
  const texts: string[] = []
  const bodyTexts: string[] = []
  const strippedByFile = new Map<string, string>()
  const walkedOrder: Array<{ file: string; rel: string; text: string }> = []
  const bibItems: CitationEntry[] = []

  let documentClass: string | null = null
  let documentClassOptions: string[] = []
  let bodyEndLocation: { file: string; rel?: string; line: number } | null = null
  let bodyEnded = false
  let abstractWordCount = 0
  let hasThanks = false
  const authorNamesSet = new Set<string>()
  const authorNames: string[] = []

  async function walk(file: string, depth: number, base: string): Promise<void> {
    if (visited.has(file) || visited.size >= MAX_FILES || depth > 12) return
    visited.add(file)
    const raw = await read(file)
    if (raw === null) return
    texts.push(raw)
    const text = stripComments(raw)
    strippedByFile.set(file, text)
    const relFile = path.relative(build.rootDir, file).split(path.sep).join('/')
    walkedOrder.push({ file, rel: relFile, text })

    if (documentClass === null) {
      const dc = DOCCLASS.exec(text)
      if (dc) {
        documentClass = dc[2].trim() || null
        documentClassOptions = dc[1] ? dc[1].split(',').map((s) => s.trim()).filter(Boolean) : []
      }
    }

    if (THANKS_RE.test(text)) hasThanks = true
    for (const name of parseAuthorNames(text)) {
      const k = name.toLowerCase()
      if (!authorNamesSet.has(k)) {
        authorNamesSet.add(k)
        authorNames.push(name)
      }
    }

    for (const absMatch of text.matchAll(ABSTRACT_RE)) {
      abstractWordCount += countWords([absMatch[1]])
    }

    // Detect bodyEnd marker in this file (preferring after \begin{document} when present)
    let fileBodyEndIdx = -1
    if (!bodyEnded) {
      const docStart = text.indexOf('\\begin{document}')
      const searchStart = docStart >= 0 ? docStart + 16 : 0
      const slice = text.slice(searchStart)
      const endMatch = BODY_END.exec(slice)
      if (endMatch) {
        fileBodyEndIdx = searchStart + endMatch.index
      }
    }

    type WalkEvent =
      | { kind: 'section'; index: number; match: RegExpMatchArray }
      | { kind: 'include'; index: number; match: RegExpMatchArray }
      | { kind: 'import'; index: number; match: RegExpMatchArray }
      | { kind: 'bodyEnd'; index: number }
    const events: WalkEvent[] = []
    for (const match of text.matchAll(SECTION)) events.push({ kind: 'section', index: match.index ?? 0, match })
    for (const match of text.matchAll(INCLUDE)) events.push({ kind: 'include', index: match.index ?? 0, match })
    for (const match of text.matchAll(IMPORT)) events.push({ kind: 'import', index: match.index ?? 0, match })
    if (fileBodyEndIdx >= 0) events.push({ kind: 'bodyEnd', index: fileBodyEndIdx })
    events.sort((a, b) => a.index - b.index)

    const bodyWasEndedOnEntry = bodyEnded
    for (const event of events) {
      if (event.kind === 'bodyEnd') {
        if (!bodyEnded) {
          bodyEnded = true
          bodyEndLocation = { file, rel: relFile, line: lineAt(text, event.index) }
        }
      } else if (event.kind === 'section') {
        const open = event.index + event.match[0].length - 1
        const title = groupAt(text, open)
        if (title === null || /#\d/.test(title)) continue
        outline.push({
          level: SECTION_LEVELS[event.match[1]] ?? 2,
          kind: event.match[1],
          title: plainTitle(title) || '(untitled)',
          file,
          rel: relFile,
          line: lineAt(text, event.index)
        })
      } else if (event.kind === 'include') {
        for (const name of event.match[2].split(',')) await walk(resolveTex(base, name), depth + 1, base)
      } else {
        const dir = path.resolve(path.dirname(file), event.match[1])
        await walk(resolveTex(dir, event.match[2]), depth + 1, dir)
      }
    }

    if (!bodyWasEndedOnEntry) {
      const bodySlice = fileBodyEndIdx >= 0 ? text.slice(0, fileBodyEndIdx) : text
      bodyTexts.push(bodySlice.replace(ABSTRACT_RE, ' '))
    }

    const envSpans = collectEnvSpans(text)
    for (const match of text.matchAll(LABEL)) {
      const idx = match.index ?? 0
      const floatMeta = extractLabelFloatMeta(text, idx, envSpans)
      labels.push({
        name: match[1].trim(),
        file,
        rel: relFile,
        line: lineAt(text, idx),
        context: labelContext(text, idx),
        ...(floatMeta ?? {})
      })
    }
    for (const match of text.matchAll(BIBITEM)) {
      const idx = match.index ?? 0
      bibItems.push({ key: match[1].trim(), type: 'bibitem', title: '', author: '', year: '', venue: '', file, line: lineAt(text, idx) })
    }
    for (const match of text.matchAll(NEWCOMMAND)) commands.set(match[1], { name: match[1], args: Number(match[2] ?? 0), file })
    for (const match of text.matchAll(DEF)) if (!commands.has(match[1])) commands.set(match[1], { name: match[1], args: 0, file })
    for (const match of text.matchAll(MATHOP)) commands.set(match[1], { name: match[1], args: 0, file })
    for (const match of text.matchAll(NEWENV)) environments.set(match[1].trim(), { name: match[1].trim(), args: Number(match[2] ?? 0) })
    for (const match of text.matchAll(NEWTHEOREM)) environments.set(match[1].trim(), { name: match[1].trim(), args: 0 })
    for (const match of text.matchAll(USEPACKAGE)) for (const name of match[1].split(',')) packages.add(name.trim())
    for (const match of text.matchAll(BIBLIOGRAPHY)) {
      for (const name of match[1].split(',')) {
        const bib = path.resolve(build.rootDir, name.trim())
        bibFiles.add(path.extname(bib) ? bib : `${bib}.bib`)
      }
    }
    for (const match of text.matchAll(ADDBIB)) bibFiles.add(path.resolve(build.rootDir, match[1].trim()))
  }

  await walk(build.root, 0, build.rootDir)

  // Compute OutlineEntry.words and OutlineEntry.endLine by splitting each file at heading lines
  const outlineByFile = new Map<string, OutlineEntry[]>()
  for (const entry of outline) {
    const list = outlineByFile.get(entry.file)
    if (list) list.push(entry)
    else outlineByFile.set(entry.file, [entry])
  }
  for (const [file, entries] of outlineByFile) {
    const text = strippedByFile.get(file)
    if (text === undefined) continue
    const lines = text.split(/\r?\n/)
    const sorted = entries.slice().sort((a, b) => a.line - b.line)
    for (let i = 0; i < sorted.length; i += 1) {
      const current = sorted[i]
      const next = sorted[i + 1]
      const endLine = next ? Math.max(current.line, next.line - 1) : lines.length
      current.endLine = endLine
      const sectionSlice = lines.slice(Math.max(0, current.line - 1), endLine).join('\n')
      current.words = countWords([sectionSlice])
    }
  }

  // Extract Beamer speaker notes (\note{...}) per slide
  const beamerNotes: BeamerNoteEntry[] = []
  let slide = 0
  for (const walked of walkedOrder) {
    if (documentClass !== 'beamer' && !walked.text.includes('\\note')) continue
    type NoteEvent =
      | { kind: 'frame'; index: number }
      | { kind: 'note'; index: number; len: number }
    const noteEvents: NoteEvent[] = []
    for (const m of walked.text.matchAll(FRAME_RE)) noteEvents.push({ kind: 'frame', index: m.index ?? 0 })
    for (const m of walked.text.matchAll(NOTE_RE)) noteEvents.push({ kind: 'note', index: m.index ?? 0, len: m[0].length })
    noteEvents.sort((a, b) => a.index - b.index)
    for (const ev of noteEvents) {
      if (ev.kind === 'frame') {
        slide += 1
      } else {
        const content = groupAtMultiline(walked.text, ev.index + ev.len - 1)
        if (content !== null) {
          const noteText = content.replace(/\\item\b/g, '- ').replace(/[{}]/g, '').replace(/\s+/g, ' ').trim()
          if (noteText) {
            beamerNotes.push({
              slide: Math.max(1, slide),
              line: lineAt(walked.text, ev.index),
              rel: walked.rel,
              text: noteText
            })
          }
        }
      }
    }
  }

  const files = await listProjectFiles(build.rootDir)
  const ownPdf = `${path.basename(build.root).replace(/\.[^.]+$/, '')}.pdf`
  files.images = files.images.filter((file) => file !== ownPdf)
  const declaredBibRels = [...bibFiles]
    .map((bib) => path.relative(build.rootDir, bib).split(path.sep).join('/'))
    .filter((rel) => rel && !rel.startsWith('..') && !path.isAbsolute(rel))
  if (declaredBibRels.length > 0) {
    const rest = files.bib.filter((rel) => !declaredBibRels.includes(rel))
    files.bib = [...declaredBibRels, ...rest]
  }
  if (bibFiles.size === 0) for (const file of files.bib) bibFiles.add(path.join(build.rootDir, file))

  const citations: CitationEntry[] = []
  const bibFound: string[] = []
  for (const bib of bibFiles) {
    const entries = await readBib(bib, read)
    if (entries) {
      bibFound.push(bib)
      citations.push(...entries)
    }
  }
  citations.push(...bibItems)

  const aux = build.outDir ? await readAux(build.outDir) : { labels: new Map(), cites: new Map() }
  for (const label of labels) {
    const found = aux.labels.get(label.name)
    if (found) Object.assign(label, found)
  }
  for (const entry of citations) {
    const number = aux.cites.get(entry.key)
    if (number) entry.number = number
  }

  const packageList = [...packages].filter(Boolean)
  const venueBudget = parseVenueBudget(texts, documentClass, packageList)

  return {
    outline,
    labels,
    commands: [...commands.values()],
    environments: [...environments.values()],
    packages: packageList,
    citations,
    citationSources: bibFound.length + (bibItems.length ? 1 : 0),
    files: { tex: files.tex, images: files.images, bib: files.bib },
    sources: [...visited],
    words: countWords(texts),
    documentClass,
    documentClassOptions,
    venueBudget,
    bodyWordCount: countWords(bodyTexts),
    abstractWordCount,
    bodyEndLocation,
    beamerNotes,
    authorNames,
    hasThanks
  }
}

async function listProjectFiles(rootDir: string): Promise<{ tex: string[]; images: string[]; bib: string[] }> {
  const tex: string[] = []
  const images: string[] = []
  const bib: string[] = []
  const queue: Array<{ dir: string; depth: number }> = [{ dir: rootDir, depth: 0 }]
  let seen = 0
  while (queue.length && seen < MAX_LIST) {
    const { dir, depth } = queue.shift()!
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      seen += 1
      if (entry.name.startsWith('.') || entry.name === 'node_modules') continue
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        if (depth < 4) queue.push({ dir: full, depth: depth + 1 })
        continue
      }
      const rel = path.relative(rootDir, full).split(path.sep).join('/')
      const ext = path.extname(entry.name).toLowerCase()
      if (ext === '.tex') tex.push(rel.replace(/\.tex$/i, ''))
      else if (ext === '.bib') bib.push(rel)
      else if (IMAGE_EXTS.has(ext)) images.push(rel)
    }
  }
  return { tex, images, bib }
}

const ACCENTS: Record<string, string> = { '`': '\u0300', "'": '\u0301', '^': '\u0302', '~': '\u0303', '=': '\u0304', u: '\u0306', '.': '\u0307', '"': '\u0308', H: '\u030b', v: '\u030c', c: '\u0327', k: '\u0328' }
const LETTERS: Record<string, string> = { i: 'ı', j: 'ȷ', ss: 'ß', o: 'ø', O: 'Ø', aa: 'å', AA: 'Å', ae: 'æ', AE: 'Æ', oe: 'œ', OE: 'Œ', l: 'ł', L: 'Ł' }

export function bibText(value: string): string {
  return value
    .replace(/\\(ss|aa|AA|ae|AE|oe|OE|[ijoOlL])(?![A-Za-z])\s*(?:\{\})?/g, (_, name: string) => LETTERS[name] ?? name)
    .replace(/\\([`'^~=".]|[uHvck](?![A-Za-z]))\s*(?:\{\s*([A-Za-zıȷ])\s*\}|([A-Za-zıȷ]))/g, (_, accent: string, braced: string, bare: string) => `${(braced ?? bare).replace('ı', 'i').replace('ȷ', 'j')}${ACCENTS[accent] ?? ''}`.normalize('NFC'))
    .replace(/\\([&%$#_])/g, '$1')
    .replace(/\\([A-Za-z]+)\s*/g, (_, name: string) => (/^(?:TeX|LaTeX|BibTeX|XeTeX|LuaTeX)$/.test(name) ? name : ''))
    .replace(/[{}]/g, '')
    .replace(/~/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

function bibRawField(value: string): string {
  return value
    .replace(/\\([&%$#_~])/g, '$1')
    .replace(/[{}]/g, '')
    .trim()
}

function extractBibField(body: string, name: string): string | null {
  const re = new RegExp(`(?:^|[,\\s])${name}\\s*=\\s*`, 'i')
  const m = re.exec(body)
  if (!m) return null
  let i = m.index + m[0].length
  while (i < body.length && /\s/.test(body[i])) i += 1
  if (i >= body.length) return null
  const delim = body[i]
  if (delim === '{') {
    let depth = 0
    for (let j = i; j < body.length; j += 1) {
      if (body[j] === '\\') {
        j += 1
        continue
      }
      if (body[j] === '{') depth += 1
      else if (body[j] === '}') {
        depth -= 1
        if (depth === 0) return body.slice(i + 1, j)
      }
    }
    return body.slice(i + 1)
  }
  if (delim === '"') {
    let depth = 0
    for (let j = i + 1; j < body.length; j += 1) {
      if (body[j] === '\\') {
        j += 1
        continue
      }
      if (body[j] === '{') depth += 1
      else if (body[j] === '}' && depth > 0) depth -= 1
      else if (body[j] === '"' && depth === 0) return body.slice(i + 1, j)
    }
    return body.slice(i + 1)
  }
  // Bare value (e.g. year = 2024 or month = jan)
  const bare = /^([^,\s}]+)/.exec(body.slice(i))
  return bare ? bare[1] : null
}

function normalizeDoiValue(raw: string): string {
  return raw
    .trim()
    .replace(/^https?:\/\/(?:dx\.)?doi\.org\//i, '')
    .replace(/^doi:\s*/i, '')
    .trim()
}

function extractArxivIdFromFields(eprint: string, archivePrefix: string, eprintType: string, url: string, doi: string): string {
  const isArxivEprint =
    Boolean(eprint) &&
    (/arxiv/i.test(archivePrefix) || /arxiv/i.test(eprintType) || /^(?:\d{4}\.\d{4,5}|[a-z-]+\/\d{7})(?:v\d+)?$/i.test(eprint))
  if (isArxivEprint) {
    return eprint.replace(/^arXiv:\s*/i, '').trim()
  }
  const urlMatch = /arxiv\.org\/(?:abs|pdf|html)\/([A-Za-z-]+\/\d{7}(?:v\d+)?|\d{4}\.\d{4,5}(?:v\d+)?)/i.exec(url)
  if (urlMatch) return urlMatch[1]
  const doiMatch = /^10\.48550\/arXiv\.([A-Za-z-]+\/\d{7}(?:v\d+)?|\d{4}\.\d{4,5}(?:v\d+)?)$/i.exec(doi)
  if (doiMatch) return doiMatch[1]
  return ''
}

export function parseBibText(text: string, file?: string): CitationEntry[] {
  const entries: CitationEntry[] = []
  const ENTRY = /@(\w+)\s*[{(]\s*([^,\s{}]+)\s*,/g
  for (const match of text.matchAll(ENTRY)) {
    const type = match[1].toLowerCase()
    if (type === 'comment' || type === 'string' || type === 'preamble') continue
    const start = (match.index ?? 0) + match[0].length
    const window = text.slice(start, start + 16384)
    const next = window.search(/\n\s*@\w+\s*[{(]/)
    const body = next === -1 ? window : window.slice(0, next)
    const field = (name: string) => {
      const val = extractBibField(body, name)
      return val !== null ? bibText(val) : ''
    }
    const rawField = (name: string) => {
      const val = extractBibField(body, name)
      return val !== null ? bibRawField(val) : ''
    }
    const doi = normalizeDoiValue(rawField('doi'))
    const url = rawField('url')
    const arxiv = extractArxivIdFromFields(
      rawField('eprint') || rawField('arxiv') || rawField('arxivid'),
      rawField('archiveprefix'),
      rawField('eprinttype'),
      url,
      doi
    )
    const abstract = field('abstract')
    const line = lineAt(text, match.index ?? 0)
    entries.push({
      key: match[2],
      type,
      title: field('title'),
      author: field('author'),
      year: field('year') || field('date').slice(0, 4),
      venue: field('journal') || field('journaltitle') || field('booktitle') || field('publisher') || field('school') || field('institution') || field('howpublished'),
      ...(file ? { file, line } : {}),
      ...(doi ? { doi } : {}),
      ...(arxiv ? { arxiv } : {}),
      ...(url ? { url } : {}),
      ...(abstract ? { abstract } : {})
    })
  }
  return entries
}

async function readBib(file: string, read: (f: string) => Promise<string | null>): Promise<CitationEntry[] | null> {
  const text = await read(file)
  if (text === null || text === undefined) return null
  return parseBibText(text, file)
}

export function labelContext(text: string, index: number): string {
  const before = text.slice(Math.max(0, index - 3000), index)
  const heading = /\\(part|chapter|section|subsection|subsubsection|paragraph)\*?\s*(?:\[[^\]]*\])?\s*\{/g
  let lastHeading: RegExpMatchArray | null = null
  for (const match of before.matchAll(heading)) lastHeading = match
  const stack: Array<{ name: string; at: number }> = []
  for (const match of before.matchAll(/\\(begin|end)\s*\{([^}]+)\}/g)) {
    if (match[1] === 'begin') stack.push({ name: match[2], at: match.index ?? 0 })
    else if (stack.length && stack[stack.length - 1].name === match[2]) stack.pop()
  }
  const env = stack.filter((entry) => entry.name !== 'document').pop()
  if (lastHeading && (!env || (lastHeading.index ?? 0) > env.at) && before.length - (lastHeading.index ?? 0) < 400) {
    const title = groupAt(before, (lastHeading.index ?? 0) + lastHeading[0].length - 1)
    if (title !== null) return `${lastHeading[1]}: ${plainTitle(title)}`
  }
  if (env) {
    const start = Math.max(0, index - 3000) + env.at
    const close = text.indexOf(`\\end{${env.name}}`, index)
    const body = text.slice(start, close === -1 ? index + 1500 : close)
    const caption = /\\caption\*?\s*(?:\[[^\]]*\])?\s*\{/.exec(body)
    const title = caption ? groupAt(body, caption.index + caption[0].length - 1) : null
    return title ? `${env.name}: ${plainTitle(title)}` : env.name
  }
  const lineStart = text.lastIndexOf('\n', index) + 1
  const lineEnd = text.indexOf('\n', index)
  return plainTitle(text.slice(lineStart, lineEnd === -1 ? undefined : lineEnd)).slice(0, 120)
}

async function readAux(outDir: string): Promise<{
  labels: Map<string, { number: string | null; page: string | null }>
  cites: Map<string, string>
}> {
  const labels = new Map<string, { number: string | null; page: string | null }>()
  const cites = new Map<string, string>()
  const queue: Array<{ dir: string; depth: number }> = [{ dir: outDir, depth: 0 }]
  while (queue.length) {
    const { dir, depth } = queue.shift()!
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        if (depth < 4) queue.push({ dir: full, depth: depth + 1 })
        continue
      }
      if (!entry.name.endsWith('.aux')) continue
      const text = await readFile(full, 'utf8').catch(() => '')
      for (const match of text.matchAll(/\\newlabel\{([^}]+)\}\{\{((?:[^{}]|\{[^{}]*\})*)\}\{((?:[^{}]|\{[^{}]*\})*)\}/g)) {
        if (match[1].endsWith('@cref')) continue
        labels.set(match[1], { number: plainTitle(match[2]) || null, page: plainTitle(match[3]) || null })
      }
      for (const match of text.matchAll(/\\bibcite\{([^}]+)\}\{(\{?)([^{}]*)/g)) cites.set(match[1], match[3])
    }
  }
  return { labels, cites }
}

export function countWords(texts: string[]): number {
  let words = 0
  for (const text of texts) {
    let body = stripComments(text)
    const start = body.indexOf('\\begin{document}')
    if (start >= 0) body = body.slice(start + 16)
    const end = body.indexOf('\\end{document}')
    if (end >= 0) body = body.slice(0, end)
    body = body
      .replace(/\$\$[\s\S]*?\$\$|\\\[[\s\S]*?\\\]|\$[^$]*\$|\\\([\s\S]*?\\\)/g, ' ')
      .replace(/\\begin\{(equation|align|gather|multline|eqnarray|displaymath|math|verbatim|lstlisting|minted|tikzpicture)\*?\}[\s\S]*?\\end\{\1\*?\}/g, ' ')
      .replace(/\\(?:label|ref|eqref|cref|Cref|cite\w*|includegraphics|input|include|bibliography\w*|usepackage|documentclass|begin|end|vspace|hspace|newcommand|renewcommand|setlength|addcontentsline)\*?\s*(?:\[[^\]]*\])*\s*(?:\{[^}]*\})*/g, ' ')
      .replace(/\\[a-zA-Z@]+\*?/g, ' ')
      .replace(/[{}[\]&~\\#^_]/g, ' ')
    words += (body.match(/[\p{L}\p{N}][\p{L}\p{N}'’-]*/gu) ?? []).length
  }
  return words
}
