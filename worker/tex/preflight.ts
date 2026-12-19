// Preflight & Anonymity Guard (#8): transport-agnostic submission checklist for Lumen TeX.
import { createHash } from 'node:crypto'
import * as path from 'node:path'
import type { OrcaWorkerApi } from 'orca/worker'
import { isCameraReadyDocument } from '../../src/latex/venues'
import { CONFLICT_MINE, CONFLICT_OUTSIDE } from '../../src/merge'
import type { CitationEntry, Issue, PreflightItem, PreflightReport, ProjectData } from '../../src/protocol'
import { stripComments } from './project'

export interface PreflightInput {
  projectDir: string
  readFile: (relPath: string) => Promise<string | null>
  readFiles?: (relPaths: string[]) => Promise<Record<string, string | null>>
  listFiles: () => Promise<Array<string | { rel: string }>>
  scan: ProjectData
  issues?: Issue[]
  blind?: boolean
  reviewAuthor?: string
  gitUserName?: string | null
  hiddenPaths?: string[]
}

const IMAGE_EXTS = ['.png', '.jpg', '.jpeg', '.pdf', '.eps', '.svg', '.gif', '.tif', '.tiff']
const CAMERA_READY_OPTIONS = new Set(['final', 'accepted', 'preprint', 'camera-ready', 'nonanonymous', 'anonymous=false'])
const ANON_PLACEHOLDERS = new Set(['anonymous', 'anon', 'author', 'authors', 'reviewer', 'n/a', 'none', 'unknown', 'tbd'])
const ANON_URL_HANDLES = new Set(['anonymous', 'anon', 'example', 'placeholder', 'your-org', 'yourname', 'user', 'org'])

function makeItemId(rule: string, file: string | null, line: number | null, detail: string): string {
  const hash = createHash('sha256')
    .update(`${rule}|${file ?? ''}|${detail}`)
    .digest('hex')
    .slice(0, 12)
  return `${rule}:${file ?? 'project'}:${line ?? 0}:${hash}`
}

function toRelPosix(projectDir: string, filePath: string): string {
  const normProj = projectDir.replace(/\\/g, '/').replace(/\/+$/, '')
  const normFile = filePath.replace(/\\/g, '/')
  if (normFile === normProj) return ''
  if (normFile.startsWith(`${normProj}/`)) return normFile.slice(normProj.length + 1)
  if (!path.posix.isAbsolute(normFile) && !/^[A-Za-z]:\//.test(normFile)) {
    return normFile.replace(/^\.\//, '')
  }
  const rel = path.relative(projectDir, filePath).split(path.sep).join('/')
  return rel.startsWith('..') ? normFile : rel
}

function lineNumberAt(text: string, index: number): number {
  let line = 1
  for (let i = 0; i < index; i += 1) {
    if (text.charCodeAt(i) === 10) line += 1
  }
  return line
}

function readBalancedGroup(text: string, openIdx: number, maxLen = 8192): string | null {
  if (text[openIdx] !== '{') return null
  let depth = 0
  const limit = Math.min(text.length, openIdx + maxLen)
  for (let i = openIdx; i < limit; i += 1) {
    const ch = text[i]
    if (ch === '\\') {
      i += 1
      continue
    }
    if (ch === '{') depth += 1
    else if (ch === '}') {
      depth -= 1
      if (depth === 0) return text.slice(openIdx + 1, i)
    }
  }
  return null
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function normalizeDoi(doi: string): string {
  return doi
    .trim()
    .replace(/^https?:\/\/(?:dx\.)?doi\.org\//i, '')
    .replace(/^doi:\s*/i, '')
    .toLowerCase()
}

function resolveDefaultBlindMode(
  scan: ProjectData,
  blind?: boolean,
  preambleText?: string
): 'blind' | 'camera-ready' {
  if (typeof blind === 'boolean') return blind ? 'blind' : 'camera-ready'
  if (
    isCameraReadyDocument({
      documentClassOptions: scan.documentClassOptions,
      preambleText
    })
  ) {
    return 'camera-ready'
  }
  return 'blind'
}

function collectCandidateNames(scan: ProjectData, reviewAuthor?: string, gitUserName?: string | null): {
  fullNames: string[]
  surnames: string[]
} {
  const rawNames = [...(scan.authorNames ?? [])]
  if (reviewAuthor && reviewAuthor.trim()) rawNames.push(reviewAuthor.trim())
  if (gitUserName && gitUserName.trim()) rawNames.push(gitUserName.trim())

  const fullSet = new Set<string>()
  const surnameSet = new Set<string>()
  for (const raw of rawNames) {
    const clean = raw.replace(/\s+/g, ' ').trim()
    if (!clean || clean.length < 3) continue
    const lower = clean.toLowerCase()
    if (ANON_PLACEHOLDERS.has(lower) || /\banonymous\b/i.test(clean)) continue
    fullSet.add(clean)
    const tokens = clean.split(/\s+/).filter(Boolean)
    const last = tokens[tokens.length - 1]?.replace(/[^A-Za-zÀ-ÖØ-öø-ÿ-]/g, '') ?? ''
    if (last.length >= 4 && !ANON_PLACEHOLDERS.has(last.toLowerCase())) {
      surnameSet.add(last)
    }
  }
  return { fullNames: [...fullSet], surnames: [...surnameSet] }
}

function extractGraphicsPaths(strippedText: string): string[] {
  const paths: string[] = []
  const re = /\\graphicspath\s*\{([\s\S]*?)\}\s*(?=\n|$|\\)/g
  for (const m of strippedText.matchAll(re)) {
    for (const inner of m[1].matchAll(/\{([^{}]+)\}/g)) {
      const p = inner[1].trim().replace(/\\/g, '/').replace(/^\/+/, '').replace(/\/+$/, '')
      if (p) paths.push(p)
    }
  }
  return paths
}

function matchFigureInFiles(
  refRaw: string,
  texRel: string,
  graphicsPaths: string[],
  fileSet: ReadonlySet<string>
): string | null {
  const ref = refRaw.trim().replace(/\\/g, '/')
  if (!ref || ref.startsWith('/') || /^[A-Za-z]:\//.test(ref)) return null
  const texDir = path.posix.dirname(texRel)
  const bases = [ref]
  if (texDir && texDir !== '.') bases.push(path.posix.normalize(path.posix.join(texDir, ref)))
  for (const gp of graphicsPaths) {
    bases.push(path.posix.normalize(path.posix.join(gp, ref)))
    if (texDir && texDir !== '.') bases.push(path.posix.normalize(path.posix.join(texDir, gp, ref)))
  }

  const hasExt = /\.[A-Za-z0-9]{1,8}$/.test(ref)
  for (const base of bases) {
    const clean = base.replace(/^\.\//, '')
    if (fileSet.has(clean)) return clean
    if (!hasExt) {
      for (const ext of IMAGE_EXTS) {
        if (fileSet.has(`${clean}${ext}`)) return `${clean}${ext}`
        if (fileSet.has(`${clean}${ext.toUpperCase()}`)) return `${clean}${ext.toUpperCase()}`
      }
    }
  }
  return null
}

async function mapWithConcurrency<T, R>(
  items: ReadonlyArray<T>,
  limit: number,
  fn: (item: T) => Promise<R>
): Promise<R[]> {
  if (items.length === 0) return []
  const results = new Array<R>(items.length)
  let next = 0
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (;;) {
      const idx = next
      next += 1
      if (idx >= items.length) break
      results[idx] = await fn(items[idx])
    }
  })
  await Promise.all(workers)
  return results
}

export async function runPreflight(input: PreflightInput): Promise<PreflightReport> {
  const { projectDir, readFile, readFiles, listFiles, scan, issues = [], reviewAuthor, gitUserName } = input
  const venue = scan.venueBudget?.venue ?? scan.documentClass ?? null

  const blockers: PreflightItem[] = []
  const anonymity: PreflightItem[] = []
  const warnings: PreflightItem[] = []
  const seenIds = new Set<string>()

  const pushItem = (
    bucket: PreflightItem[],
    category: PreflightItem['category'],
    rule: string,
    file: string | null,
    line: number | null,
    message: string,
    snippet?: string
  ) => {
    const id = makeItemId(rule, file, line, snippet ?? message)
    if (seenIds.has(id)) return
    seenIds.add(id)
    bucket.push({ id, category, rule, file, line, message, ...(snippet ? { snippet } : {}) })
  }

  // Load project file list
  const listedRaw = await listFiles().catch(() => [])
  const listedFiles = listedRaw.map((entry) => (typeof entry === 'string' ? entry : entry.rel).replace(/\\/g, '/').replace(/^\.\//, ''))
  const fileSet = new Set(listedFiles)

  // Read .tex sources scoped to main.tex include closure (`scan.sources`), falling back only when empty.
  const sourceRelList: string[] = []
  const seenSources = new Set<string>()
  const addSource = (p: string) => {
    const rel = toRelPosix(projectDir, p)
    if (rel && !seenSources.has(rel)) {
      seenSources.add(rel)
      sourceRelList.push(rel)
    }
  }
  for (const src of scan.sources ?? []) addSource(src)
  if (sourceRelList.length === 0) {
    for (const texNoExt of scan.files?.tex ?? []) addSource(texNoExt.endsWith('.tex') ? texNoExt : `${texNoExt}.tex`)
  }

  const bibRelList: string[] = []
  const seenBibs = new Set<string>()
  for (const bibRelRaw of scan.files?.bib ?? []) {
    const bibRel = toRelPosix(projectDir, bibRelRaw)
    if (bibRel && !seenBibs.has(bibRel)) {
      seenBibs.add(bibRel)
      bibRelList.push(bibRel)
    }
  }

  const texTexts = new Map<string, { raw: string; stripped: string }>()
  const bibTexts = new Map<string, string>()

  const batched = readFiles ? await readFiles([...sourceRelList, ...bibRelList]).catch(() => null) : null
  if (batched) {
    for (const rel of sourceRelList) {
      const raw = batched[rel]
      if (typeof raw === 'string') texTexts.set(rel, { raw, stripped: stripComments(raw) })
    }
    for (const bibRel of bibRelList) {
      const raw = batched[bibRel]
      if (typeof raw === 'string') bibTexts.set(bibRel, raw)
    }
  } else {
    const projPosix = projectDir.replace(/\\/g, '/')
    await mapWithConcurrency(sourceRelList, 8, async (rel) => {
      const raw = (await readFile(rel).catch(() => null)) ?? (await readFile(path.posix.join(projPosix, rel)).catch(() => null))
      if (typeof raw === 'string') {
        texTexts.set(rel, { raw, stripped: stripComments(raw) })
      }
    })
    await mapWithConcurrency(bibRelList, 8, async (bibRel) => {
      const raw = await readFile(bibRel).catch(() => null)
      if (typeof raw === 'string') bibTexts.set(bibRel, raw)
    })
  }

  const preambleText = [...texTexts.values()]
    .map(({ raw }) => {
      const idx = raw.indexOf('\\begin{document}')
      return idx >= 0 ? raw.slice(0, idx) : raw
    })
    .join('\n')
  const mode = resolveDefaultBlindMode(scan, input.blind, preambleText)

  // Gather graphics paths and known labels / citations
  const graphicsPaths: string[] = []
  const definedLabels = new Set((scan.labels ?? []).map((l) => l.name))
  for (const { stripped } of texTexts.values()) {
    graphicsPaths.push(...extractGraphicsPaths(stripped))
    for (const m of stripped.matchAll(/\\label\s*\{([^}]+)\}/g)) {
      definedLabels.add(m[1].trim())
    }
  }

  const citationsByKey = new Map((scan.citations ?? []).map((c) => [c.key, c]))
  const definedCitations = new Set(citationsByKey.keys())

  const referencedLabels = new Set<string>()
  const citedKeys = new Set<string>()
  const referencedImages = new Set<string>()
  let hasNociteAll = false

  // Candidate author names for anonymity guard
  const candidates = collectCandidateNames(scan, reviewAuthor, gitUserName)

  // ------------------------------------------------------------------ Scan TeX files
  for (const [rel, { raw, stripped }] of texTexts) {
    const rawLines = raw.split(/\r?\n/)
    const strippedLines = stripped.split(/\r?\n/)

    // 1. Conflict markers (raw)
    for (let i = 0; i < rawLines.length; i += 1) {
      const lineText = rawLines[i]
      if (
        lineText.includes(CONFLICT_OUTSIDE) ||
        lineText.includes(CONFLICT_MINE) ||
        /^<<<<<<<\s/.test(lineText) ||
        /^=======\s*$/.test(lineText) ||
        /^>>>>>>>\s/.test(lineText)
      ) {
        pushItem(blockers, 'blocker', 'conflict-marker', rel, i + 1, 'Unresolved merge conflict marker.', lineText.trim().slice(0, 100))
      }
    }

    // 2. Undefined \ref / \cref / \eqref / \autoref / \pageref
    for (const m of stripped.matchAll(/\\(?:eq|page|auto|name|[cC])?ref\*?\s*\{([^}]+)\}/g)) {
      const idx = m.index ?? 0
      const line = lineNumberAt(stripped, idx)
      for (const key of m[1].split(',').map((s) => s.trim()).filter(Boolean)) {
        if (/^#\d/.test(key)) continue
        referencedLabels.add(key)
        if (!definedLabels.has(key)) {
          pushItem(blockers, 'blocker', 'undefined-ref', rel, line, `Undefined reference \`${key}\`.`, m[0])
        }
      }
    }

    // 3. Undefined \cite*
    for (const m of stripped.matchAll(/\\([a-zA-Z]*cite[a-zA-Z]*)\*?\s*(?:\[[^\]]*\])*\s*\{([^}]+)\}/g)) {
      const cmd = m[1]
      if (cmd === 'defcitealias' || cmd === 'newcites') continue
      const idx = m.index ?? 0
      const line = lineNumberAt(stripped, idx)
      if (cmd === 'nocite' && m[2].split(',').some((s) => s.trim() === '*')) {
        hasNociteAll = true
        continue
      }
      for (const key of m[2].split(',').map((s) => s.trim()).filter(Boolean)) {
        if (/^#\d/.test(key)) continue
        citedKeys.add(key)
        if (!definedCitations.has(key)) {
          pushItem(blockers, 'blocker', 'undefined-cite', rel, line, `Undefined citation \`${key}\`.`, m[0])
        } else if (mode === 'blind' && candidates.surnames.length > 0) {
          const entry = citationsByKey.get(key)
          if (entry?.author) {
            const lineText = strippedLines[line - 1] ?? ''
            const hasFirstPerson = /\b(?:we|our|us|my|previous|prior)\b/i.test(lineText)
            const authorMatch = candidates.surnames.some((s) => new RegExp(`\\b${escapeRegex(s)}\\b`, 'i').test(entry.author))
            if (hasFirstPerson && authorMatch) {
              pushItem(
                anonymity,
                'anonymity',
                'self-citation-leak',
                rel,
                line,
                `Possible self-citation leak with first-person phrasing around \\${cmd}{${key}}.`,
                lineText.trim().slice(0, 100)
              )
            }
          }
        }
      }
    }

    // 4. Missing figures & absolute paths in \includegraphics / \input / \include / \bibliography
    for (const m of stripped.matchAll(/\\includegraphics\s*(?:\[[^\]]*\])?\s*\{([^}]+)\}/g)) {
      const figRef = m[1].trim()
      if (!figRef || /^#\d/.test(figRef)) continue
      const idx = m.index ?? 0
      const line = lineNumberAt(stripped, idx)
      if (figRef.startsWith('/') || /^[A-Za-z]:[\\/]/.test(figRef)) {
        pushItem(warnings, 'warning', 'absolute-path', rel, line, `Absolute figure path \`${figRef}\` may fail on another machine or arXiv.`, m[0])
        continue
      }
      const matched = matchFigureInFiles(figRef, rel, graphicsPaths, fileSet)
      if (matched) {
        referencedImages.add(matched)
      } else {
        pushItem(blockers, 'blocker', 'missing-figure', rel, line, `Figure file \`${figRef}\` not found in project.`, m[0])
      }
    }

    for (const m of stripped.matchAll(/\\(input|include|subfile|bibliography|addbibresource)\s*(?:\[[^\]]*\])?\s*\{([^}]+)\}/g)) {
      const idx = m.index ?? 0
      const line = lineNumberAt(stripped, idx)
      for (const p of m[2].split(',').map((s) => s.trim()).filter(Boolean)) {
        if (p.startsWith('/') || /^[A-Za-z]:[\\/]/.test(p)) {
          pushItem(warnings, 'warning', 'absolute-path', rel, line, `Absolute path \`${p}\` in \\${m[1]} may fail on another machine or arXiv.`, m[0])
        }
      }
    }

    // 5. Camera-ready options & anonymity checks in blind mode
    if (mode === 'blind') {
      for (const m of stripped.matchAll(/\\(documentclass|usepackage|RequirePackage)\s*\[([^\]]+)\]\s*\{([^}]+)\}/g)) {
        const idx = m.index ?? 0
        const line = lineNumberAt(stripped, idx)
        const opts = m[2].split(',').map((o) => o.trim().toLowerCase()).filter(Boolean)
        for (const opt of opts) {
          if (CAMERA_READY_OPTIONS.has(opt)) {
            pushItem(
              blockers,
              'blocker',
              'camera-ready-option-in-blind',
              rel,
              line,
              `Camera-ready option \`[${opt}]\` enabled on \\${m[1]}{${m[3].trim()}} while in blind mode.`,
              m[0]
            )
          }
        }
      }

      // PDF metadata author leaks (\hypersetup{pdfauthor=...} or \pdfinfo{/Author(...)})
      for (const m of stripped.matchAll(/pdfauthor\s*=\s*\{([^}]*)\}|\/Author\s*\(([^)]*)\)/gi)) {
        const val = (m[1] ?? m[2] ?? '').trim()
        if (val && !ANON_PLACEHOLDERS.has(val.toLowerCase()) && !/\banonymous\b/i.test(val)) {
          const line = lineNumberAt(stripped, m.index ?? 0)
          pushItem(anonymity, 'anonymity', 'pdf-metadata-author', rel, line, `Possible PDF metadata author leak: \`${val}\`.`, m[0])
        }
      }

      // Non-anonymous \author{...}
      for (const m of stripped.matchAll(/\\author\s*(?:\[[^\]]*\])?\s*\{/g)) {
        const idx = m.index ?? 0
        const open = idx + m[0].length - 1
        const group = readBalancedGroup(stripped, open)
        const preview = group !== null ? group : stripped.slice(open + 1, open + 80)
        if (preview.trim() && !/\banonymous\b/i.test(preview) && (scan.authorNames?.length ?? 0) > 0) {
          const line = lineNumberAt(stripped, idx)
          pushItem(
            anonymity,
            'anonymity',
            'author-name-in-tex',
            rel,
            line,
            `Non-anonymous \\author{...} block (${scan.authorNames!.slice(0, 3).join(', ')}) present in blind mode.`,
            preview.replace(/\s+/g, ' ').trim().slice(0, 80)
          )
        }
      }

      // \thanks / acknowledgements
      for (const m of stripped.matchAll(/\\thanks\b|\\begin\s*\{acks?(?:nowledgements?)?\}|\\acks?\b|\\(?:section|paragraph)\*?\s*\{\s*Acknowledg(?:e)?ments?\s*\}/gi)) {
        const line = lineNumberAt(stripped, m.index ?? 0)
        pushItem(anonymity, 'anonymity', 'acknowledgements-in-blind', rel, line, `Possible leak: \`${m[0]}\` (acknowledgements) in blind mode.`, m[0])
      }

      // github.com / gitlab.com / huggingface.co URLs
      for (const m of stripped.matchAll(/https?:\/\/(?:www\.)?(github\.com|gitlab\.com|bitbucket\.org|huggingface\.co)\/([A-Za-z0-9_.-]+)/gi)) {
        const handle = m[2].toLowerCase()
        if (ANON_URL_HANDLES.has(handle)) continue
        const line = lineNumberAt(stripped, m.index ?? 0)
        pushItem(anonymity, 'anonymity', 'identifying-url', rel, line, `Possible identifying repository URL \`${m[0]}\` in blind mode.`, m[0])
      }

      // "our previous work [X]" / first-person prior work
      for (const m of stripped.matchAll(/\b(?:our|my)\s+(?:previous|prior|earlier|recent|own)\s+(?:work|paper|study|method|approach|system|code|repository|repo)\b/gi)) {
        const line = lineNumberAt(stripped, m.index ?? 0)
        pushItem(anonymity, 'anonymity', 'first-person-prior-work', rel, line, `Possible anonymity leak: "${m[0]}" may reveal authorship.`, m[0])
      }

      // Author names / gitUserName / reviewAuthor in body text
      const docIdx = stripped.indexOf('\\begin{document}')
      const bodyStartIdx = docIdx >= 0 ? docIdx + 16 : 0
      const bodyOnly = stripped.slice(bodyStartIdx)
      if (bodyOnly) {
        const fullMatchers = candidates.fullNames.map((name) => ({
          name,
          re: new RegExp(`\\b${escapeRegex(name)}\\b`, 'i')
        }))
        const surnameMatchers = candidates.surnames.map((surname) => ({
          surname,
          re: new RegExp(`\\b${escapeRegex(surname)}\\b`)
        }))
        const bodyLines = bodyOnly.split(/\r?\n/)
        const bodyStartLine = lineNumberAt(stripped, bodyStartIdx)
        for (let i = 0; i < bodyLines.length; i += 1) {
          const lineText = bodyLines[i]
          if (!lineText.trim() || /\\author\b|\\thanks\b/.test(lineText)) continue
          const lineNum = bodyStartLine + i
          let matchedFull = false
          for (const { name, re } of fullMatchers) {
            if (re.test(lineText)) {
              matchedFull = true
              pushItem(
                anonymity,
                'anonymity',
                'author-name-leak',
                rel,
                lineNum,
                `Possible author name leak ("${name}") in body text.`,
                lineText.trim().slice(0, 100)
              )
            }
          }
          if (!matchedFull) {
            for (const { surname, re } of surnameMatchers) {
              if (re.test(lineText)) {
                pushItem(
                  anonymity,
                  'anonymity',
                  'author-name-leak',
                  rel,
                  lineNum,
                  `Possible author surname leak ("${surname}") in body text.`,
                  lineText.trim().slice(0, 100)
                )
              }
            }
          }
        }
      }
    }

    // 6. Warnings: TODO/FIXME/XXX/\todo/\textcolor{red}, leftover % REVIEW / changes markup, repeated words
    for (let i = 0; i < rawLines.length; i += 1) {
      const lineText = rawLines[i]
      const todoRaw = /\b(TODO|FIXME|XXX)\b/.exec(lineText)
      if (todoRaw) {
        pushItem(warnings, 'warning', 'todo-marker', rel, i + 1, `Leftover \`${todoRaw[1]}\` marker.`, lineText.trim().slice(0, 100))
      }
      if (/^\s*%\s*REVIEW(?:\[[^\]]*\])?\s*:/.test(lineText)) {
        pushItem(warnings, 'warning', 'leftover-review-markup', rel, i + 1, 'Leftover `% REVIEW:` comment.', lineText.trim().slice(0, 100))
      }
    }

    for (let i = 0; i < strippedLines.length; i += 1) {
      const lineText = strippedLines[i]
      const todoTex = /(\\todo\b|\\textcolor\s*\{\s*red\s*\})/.exec(lineText)
      if (todoTex) {
        pushItem(warnings, 'warning', 'todo-marker', rel, i + 1, `Leftover \`${todoTex[1]}\` markup.`, lineText.trim().slice(0, 100))
      }
      const changesTex = /\\(added|deleted|replaced|comment)\s*(?:\[[^\]]*\])?\s*\{/.exec(lineText)
      if (changesTex) {
        pushItem(
          warnings,
          'warning',
          'leftover-review-markup',
          rel,
          i + 1,
          `Leftover \`changes\` package macro \`\\${changesTex[1]}\`.`,
          lineText.trim().slice(0, 100)
        )
      }

      // Repeated words on plain prose (strip math and TeX commands first)
      const prose = lineText
        .replace(/\$[^$]*\$/g, ' ')
        .replace(/\\[A-Za-z@]+\*?(?:\[[^\]]*\])?(?:\{[^}]*\})?/g, ' ')
        .replace(/[{}[\]~]/g, ' ')
      const rep = /\b([A-Za-z]{2,})\s+\1\b/i.exec(prose)
      if (rep) {
        pushItem(
          warnings,
          'warning',
          'repeated-word',
          rel,
          i + 1,
          `Repeated word "${rep[1]} ${rep[1]}".`,
          lineText.trim().slice(0, 100)
        )
      }
    }
  }

  // Check .bib files for conflict markers
  for (const [bibRel, raw] of bibTexts) {
    const lines = raw.split(/\r?\n/)
    for (let i = 0; i < lines.length; i += 1) {
      const lineText = lines[i]
      if (/^<<<<<<<\s|^=======\s*$|^>>>>>>>\s/.test(lineText) || lineText.includes(CONFLICT_OUTSIDE) || lineText.includes(CONFLICT_MINE)) {
        pushItem(blockers, 'blocker', 'conflict-marker', bibRel, i + 1, 'Unresolved merge conflict marker in bibliography.', lineText.trim().slice(0, 100))
      }
    }
  }

  // 7. Unused labels
  for (const label of scan.labels ?? []) {
    if (!referencedLabels.has(label.name)) {
      const fileRel = label.rel ?? toRelPosix(projectDir, label.file)
      pushItem(warnings, 'warning', 'unused-label', fileRel, label.line, `Label \`${label.name}\` is never referenced.`, label.name)
    }
  }

  // 8. Unused figures (skipping user-hidden folders/files like venue instruction packs)
  const hiddenList = (input.hiddenPaths ?? []).map((p) => p.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')).filter(Boolean)
  const isHiddenPath = (rel: string) => hiddenList.some((hp) => rel === hp || rel.startsWith(`${hp}/`))
  for (const imgRel of scan.files?.images ?? []) {
    const cleanImg = imgRel.replace(/\\/g, '/').replace(/^\.\//, '')
    if (isHiddenPath(cleanImg)) continue
    if (!referencedImages.has(cleanImg)) {
      pushItem(warnings, 'warning', 'unused-figure', cleanImg, null, `Image \`${cleanImg}\` is not included by any \\includegraphics.`, cleanImg)
    }
  }

  // 9. Unused bib entries, duplicate keys & duplicate DOIs
  const seenBibKeys = new Map<string, CitationEntry>()
  const seenBibDois = new Map<string, CitationEntry>()
  for (const entry of scan.citations ?? []) {
    const fileRel = entry.file ? toRelPosix(projectDir, entry.file) : null
    const prevKey = seenBibKeys.get(entry.key)
    if (prevKey) {
      pushItem(
        warnings,
        'warning',
        'duplicate-bib-key',
        fileRel,
        entry.line ?? null,
        `Duplicate BibTeX key \`${entry.key}\`.`,
        entry.key
      )
    } else {
      seenBibKeys.set(entry.key, entry)
    }

    if (entry.doi) {
      const normDoi = normalizeDoi(entry.doi)
      const prevDoi = seenBibDois.get(normDoi)
      if (prevDoi && prevDoi.key !== entry.key) {
        pushItem(
          warnings,
          'warning',
          'duplicate-bib-doi',
          fileRel,
          entry.line ?? null,
          `Duplicate DOI \`${normDoi}\` shared by \`${prevDoi.key}\` and \`${entry.key}\`.`,
          normDoi
        )
      } else {
        seenBibDois.set(normDoi, entry)
      }
    }

    if (!hasNociteAll && !citedKeys.has(entry.key)) {
      pushItem(
        warnings,
        'warning',
        'unused-bib-entry',
        fileRel,
        entry.line ?? null,
        `Bibliography entry \`${entry.key}\` is never cited.`,
        entry.key
      )
    }
  }

  // 10. Overfull boxes > 10 pt from build issues
  for (const issue of issues) {
    if (issue.severity !== 'badbox') continue
    const m = /Overfull \\[hv]box \((\d+(?:\.\d+)?)pt\b/i.exec(issue.message)
    if (m && Number(m[1]) > 10) {
      const fileRel = issue.file ? toRelPosix(projectDir, issue.file) : null
      pushItem(
        warnings,
        'warning',
        'large-overfull-box',
        fileRel,
        issue.line,
        `Large overfull box (${m[1]}pt): ${issue.message}`,
        issue.message
      )
    }
  }

  return {
    mode,
    venue,
    blockers,
    anonymity,
    warnings,
    checkedAt: Date.now()
  }
}

export interface PreflightHandlerDeps {
  resolveSession(sessionId: string): Promise<{
    projectDir: string
    readFile: (relPath: string) => Promise<string | null>
    readFiles?: (relPaths: string[]) => Promise<Record<string, string | null>>
    listFiles: () => Promise<Array<string | { rel: string }>>
    scan: ProjectData
    issues?: Issue[]
    reviewAuthor?: string
    gitUserName?: string | null
    hiddenPaths?: string[]
  } | null>
}

export function registerPreflightHandler(orca: OrcaWorkerApi, deps: PreflightHandlerDeps): { dispose(): void } {
  const sub = orca.panels.handle('latex.preflight', async (input) => {
    const sessionId = typeof input?.sessionId === 'string' ? input.sessionId : ''
    const resolved = await deps.resolveSession(sessionId)
    if (!resolved) {
      return {
        mode: input?.blind === false ? ('camera-ready' as const) : ('blind' as const),
        venue: null,
        blockers: [],
        anonymity: [],
        warnings: [],
        checkedAt: Date.now()
      }
    }
    return runPreflight({
      ...resolved,
      blind: input?.blind
    })
  })
  return { dispose: () => sub.dispose() }
}
