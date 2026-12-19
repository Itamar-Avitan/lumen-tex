// Clean Submission Bundle (.zip) builder for Lumen TeX.
// Pure Node built-ins (`zlib.deflateRawSync`, `fs/promises`, `crypto`) — zero external dependencies.
import { randomUUID } from 'node:crypto'
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { deflateRawSync } from 'node:zlib'
import {
  MAX_TEXT_FILE_BYTES,
  PDF_CHUNK_BYTES,
  READ_CHUNK_BYTES,
  type ProjectFileEntry
} from '../src/protocol'
import { isReviewSidecarPath } from './review/store'
import { isInside, isInsidePosix, isSensitiveRelPath, relativeSegments } from './tex/paths'
import type { CompileTransport, WorkspaceEntry } from './transport/index'

export const MAX_BUNDLE_BYTES = 60 * 1024 * 1024
export const LUMEN_CACHE_ROOT = path.join(
  process.platform === 'win32'
    ? process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local')
    : process.platform === 'darwin'
      ? path.join(os.homedir(), 'Library', 'Caches')
      : process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache'),
  'lumen-tex'
)
const MAX_EXPORTS = 5
const EXPORT_TTL_MS = 5 * 60 * 1000
const MAX_WALK_FILES = 300
const MAX_WALK_DEPTH = 16
const MAX_LIST_DEPTH = 8
const MAX_LIST_ENTRIES = 5000

const GRAPHIC_EXTS = ['.pdf', '.png', '.jpg', '.jpeg', '.eps', '.svg'] as const
const PROJECT_IMAGE_EXTS = new Set(['.pdf', '.png', '.jpg', '.jpeg', '.eps', '.svg', '.gif', '.webp', '.tif', '.tiff'])
const PROTECTED_SEGMENTS = new Set(['.git', '.lumen', '.lumen-review', '.orca', 'node_modules', '__pycache__'])
const SKIPPED_LOCAL_DIRS = new Set([...PROTECTED_SEGMENTS, 'build', 'dist', 'out', 'target', 'venv'])

const MAGIC_COMMENT_LINE_RE = /^[ \t]*%[ \t]*![ \t]*(?:TEX|LUMEN)\b/i
const INCLUDE_CMD_RE = /\\(input|include|subfile|InputIfFileExists)\s*\{([^}]+)\}/g
const IMPORT_CMD_RE = /\\(?:sub)?import\s*\{([^}]*)\}\s*\{([^}]+)\}/g
const DOCCLASS_RE = /\\documentclass\s*(?:\[[^\]]*\])?\s*\{([^}]+)\}/g
const LOADCLASS_RE = /\\LoadClass(?:WithOptions)?\s*(?:\[[^\]]*\])?\s*\{([^}]+)\}/g
const PACKAGE_RE = /\\(?:usepackage|RequirePackage(?:WithOptions)?)\s*(?:\[[^\]]*\])?\s*\{([^}]+)\}/g
const BIBSTYLE_RE = /\\bibliographystyle\s*\{([^}]+)\}/g
const BIBLIOGRAPHY_RE = /\\bibliography\s*\{([^}]+)\}/g
const ADDBIB_RE = /\\addbibresource\s*(?:\[[^\]]*\])?\s*\{([^}]+)\}/g
const GRAPHICSPATH_RE = /\\graphicspath\s*\{/g
const INCLUDEGRAPHICS_RE = /\\(?:includegraphics|includesvg)\s*(?:\[[^\]]*\])?\s*\{([^}]+)\}/g
const RESULTS_MAGIC_RE = /^\s*%\s*!\s*LUMEN\s+results\s*=\s*(.+?)\s*$/im

export interface ExportProjectBundleInput {
  projectDir: string
  rootFile: string
  outDir: string
  outSetting?: string
  hostKey?: string
  cacheRoot?: string
  transport: CompileTransport
  workspace?: WorkspaceEntry | null
  overlays?: Map<string, string>
  stripComments?: boolean
  excludeUnused?: boolean
  includeBbl?: boolean
}

export interface ExportProjectBundleResult {
  ok: boolean
  exportId: string
  filename: string
  totalBytes: number
  chunks: number
  fileCount: number
  omittedUnused: string[]
  strippedFiles: number
  includedBbl: boolean
  warnings: string[]
  message?: string
}

export interface ExportBundleChunkResult {
  index: number
  total: number
  data: string
}

interface CachedBundleExport {
  id: string
  filename: string
  buffer: Buffer
  chunks: number
  createdAt: number
}

const exportCache = new Map<string, CachedBundleExport>()

function pruneExportCache(): void {
  const now = Date.now()
  for (const [id, entry] of exportCache) {
    if (now - entry.createdAt > EXPORT_TTL_MS) {
      exportCache.delete(id)
    }
  }
}

export function clearBundleExports(): void {
  exportCache.clear()
}

export function readBundleExportChunk(exportId: string, index: number): ExportBundleChunkResult {
  pruneExportCache()
  const entry = exportCache.get(exportId)
  if (!entry) {
    throw Object.assign(new Error('invalid_params: unknown or expired exportId'), { code: 'invalid_params' })
  }
  if (!Number.isSafeInteger(index) || index < 0 || index >= entry.chunks) {
    throw Object.assign(new Error('invalid_params: chunk index out of range'), { code: 'invalid_params' })
  }
  const start = index * PDF_CHUNK_BYTES
  const end = Math.min(entry.buffer.length, start + PDF_CHUNK_BYTES)
  return {
    index,
    total: entry.chunks,
    data: entry.buffer.subarray(start, end).toString('base64')
  }
}

export function sanitizeZipEntryName(rawRel: string): string | null {
  if (typeof rawRel !== 'string' || !rawRel || rawRel.includes('\0') || /[\x00-\x1f\x7f]/.test(rawRel)) {
    return null
  }
  if (rawRel.startsWith('/') || rawRel.startsWith('\\') || /^[A-Za-z]:/.test(rawRel)) {
    return null
  }
  const segs = relativeSegments(rawRel)
  if (!segs || segs.length === 0) return null
  const clean = segs.join('/')
  if (
    segs.some((seg) => PROTECTED_SEGMENTS.has(seg)) ||
    isSensitiveRelPath(clean) ||
    isReviewSidecarPath(clean)
  ) {
    return null
  }
  return clean
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let i = 0; i < 256; i += 1) {
    let c = i
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    }
    table[i] = c >>> 0
  }
  return table
})()

export function crc32(buf: Buffer): number {
  let crc = 0xffffffff
  for (let i = 0; i < buf.length; i += 1) {
    crc = CRC_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8)
  }
  return (crc ^ 0xffffffff) >>> 0
}

function dosDateTime(mtimeMs: number): { dosTime: number; dosDate: number } {
  const d = new Date(Number.isFinite(mtimeMs) && mtimeMs > 0 ? mtimeMs : Date.now())
  const year = Math.max(1980, Math.min(2107, d.getFullYear()))
  const month = d.getMonth() + 1
  const day = d.getDate()
  const hours = d.getHours()
  const minutes = d.getMinutes()
  const seconds = Math.floor(d.getSeconds() / 2)
  const dosTime = (hours << 11) | (minutes << 5) | seconds
  const dosDate = ((year - 1980) << 9) | (month << 5) | day
  return { dosTime, dosDate }
}

export interface ZipInputEntry {
  name: string
  data: Buffer
  mtimeMs?: number
}

export function buildZipArchive(rawEntries: ReadonlyArray<ZipInputEntry>): Buffer {
  const entries = rawEntries
    .map((e) => {
      const cleanName = sanitizeZipEntryName(e.name)
      if (!cleanName) throw new Error(`Unsafe ZIP entry name: ${e.name}`)
      return { ...e, name: cleanName }
    })
    .sort((a, b) => a.name.localeCompare(b.name))

  const localParts: Buffer[] = []
  const centralParts: Buffer[] = []
  let offset = 0

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8')
    const raw = entry.data
    const crc = crc32(raw)
    const deflated = raw.length > 0 ? deflateRawSync(raw) : Buffer.alloc(0)
    const useDeflate = raw.length > 0 && deflated.length < raw.length
    const method = useDeflate ? 8 : 0
    const payload = useDeflate ? deflated : raw
    const { dosTime, dosDate } = dosDateTime(entry.mtimeMs ?? Date.now())
    const flags = 0x0800 // UTF-8 filename

    const local = Buffer.allocUnsafe(30 + nameBuf.length)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(flags, 6)
    local.writeUInt16LE(method, 8)
    local.writeUInt16LE(dosTime, 10)
    local.writeUInt16LE(dosDate, 12)
    local.writeUInt32LE(crc, 14)
    local.writeUInt32LE(payload.length, 18)
    local.writeUInt32LE(raw.length, 22)
    local.writeUInt16LE(nameBuf.length, 26)
    local.writeUInt16LE(0, 28)
    nameBuf.copy(local, 30)

    localParts.push(local, payload)

    const central = Buffer.allocUnsafe(46 + nameBuf.length)
    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE((3 << 8) | 20, 4)
    central.writeUInt16LE(20, 6)
    central.writeUInt16LE(flags, 8)
    central.writeUInt16LE(method, 10)
    central.writeUInt16LE(dosTime, 12)
    central.writeUInt16LE(dosDate, 14)
    central.writeUInt32LE(crc, 16)
    central.writeUInt32LE(payload.length, 20)
    central.writeUInt32LE(raw.length, 24)
    central.writeUInt16LE(nameBuf.length, 28)
    central.writeUInt16LE(0, 30)
    central.writeUInt16LE(0, 32)
    central.writeUInt16LE(0, 34)
    central.writeUInt16LE(0, 36)
    central.writeUInt32LE((0o100644 << 16) >>> 0, 38)
    central.writeUInt32LE(offset, 42)
    nameBuf.copy(central, 46)

    centralParts.push(central)
    offset += local.length + payload.length
  }

  const cdBuf = Buffer.concat(centralParts)
  const eocd = Buffer.allocUnsafe(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(0, 4)
  eocd.writeUInt16LE(0, 6)
  eocd.writeUInt16LE(entries.length, 8)
  eocd.writeUInt16LE(entries.length, 10)
  eocd.writeUInt32LE(cdBuf.length, 12)
  eocd.writeUInt32LE(offset, 16)
  eocd.writeUInt16LE(0, 20)

  return Buffer.concat([...localParts, cdBuf, eocd])
}

function readBalancedGroupEnd(text: string, openBraceIdx: number): number {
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
      if (depth === 0) return i + 1
    }
  }
  return text.length
}

function trimTrailingUnescapedSpaces(line: string): string {
  const m = /[ \t]+$/.exec(line)
  if (!m) return line
  const beforeSpaces = line.slice(0, m.index)
  let backslashes = 0
  for (let i = beforeSpaces.length - 1; i >= 0 && beforeSpaces[i] === '\\'; i -= 1) {
    backslashes += 1
  }
  // Preserve `\ ` (escaped space) if backslash count is odd
  if (backslashes % 2 === 1) {
    return `${beforeSpaces} `
  }
  return beforeSpaces
}

/**
 * Strips `%` comments from LaTeX source while preserving:
 * - `\%` escaped percents
 * - `% !TEX` and `% !LUMEN` magic comments
 * - `\url{...}`, `\url|...|`, `\href{...}`, `\verb|...|`
 * - `lstlisting`, `minted`, `verbatim`, `verbatim*`, `comment` environments
 * - Line structure without introducing extra blank lines from whole-line or inline comments.
 */
export function stripLatexComments(text: string): string {
  const out: string[] = []
  let i = 0
  let lineBuf = ''
  let verbatimEnv: string | null = null

  const readLineEnd = (pos: number): string => {
    if (pos >= text.length) return ''
    if (text[pos] === '\r' && text[pos + 1] === '\n') return '\r\n'
    if (text[pos] === '\n' || text[pos] === '\r') return text[pos]
    return ''
  }

  while (i < text.length) {
    if (verbatimEnv !== null) {
      const endTag = `\\end{${verbatimEnv}}`
      const endIdx = text.indexOf(endTag, i)
      if (endIdx === -1) {
        out.push(lineBuf, text.slice(i))
        lineBuf = ''
        i = text.length
        break
      }
      const afterEnd = endIdx + endTag.length
      const chunk = lineBuf + text.slice(i, afterEnd)
      lineBuf = ''
      const lastNl = Math.max(chunk.lastIndexOf('\n'), chunk.lastIndexOf('\r'))
      if (lastNl >= 0) {
        out.push(chunk.slice(0, lastNl + 1))
        lineBuf = chunk.slice(lastNl + 1)
      } else {
        lineBuf = chunk
      }
      verbatimEnv = null
      i = afterEnd
      continue
    }

    if (lineBuf === '') {
      const nextNl = text.slice(i).search(/[\r\n]/)
      const lineEndIdx = nextNl === -1 ? text.length : i + nextNl
      const lineSlice = text.slice(i, lineEndIdx)
      if (MAGIC_COMMENT_LINE_RE.test(lineSlice)) {
        const eol = readLineEnd(lineEndIdx)
        out.push(lineSlice, eol)
        i = lineEndIdx + eol.length
        continue
      }
    }

    const ch = text[i]
    if (ch === '\r' || ch === '\n') {
      const eol = readLineEnd(i)
      out.push(lineBuf, eol)
      lineBuf = ''
      i += eol.length
      continue
    }

    if (ch === '%') {
      // Unescaped `%` comment
      let j = i
      while (j < text.length && text[j] !== '\r' && text[j] !== '\n') j += 1
      const eol = readLineEnd(j)
      if (lineBuf.trim() !== '') {
        out.push(trimTrailingUnescapedSpaces(lineBuf), eol)
      }
      lineBuf = ''
      i = j + eol.length
      continue
    }

    if (ch === '\\') {
      const rest = text.slice(i)
      // \verb*<delim>...<delim> or \verb<delim>...<delim>
      const verbMatch = /^\\verb\*?(?=[^A-Za-z])/.exec(rest)
      if (verbMatch) {
        const delimPos = i + verbMatch[0].length
        if (delimPos < text.length && text[delimPos] !== '\r' && text[delimPos] !== '\n') {
          const delim = text[delimPos]
          let endDelim = delimPos + 1
          while (
            endDelim < text.length &&
            text[endDelim] !== delim &&
            text[endDelim] !== '\r' &&
            text[endDelim] !== '\n'
          ) {
            endDelim += 1
          }
          if (endDelim < text.length && text[endDelim] === delim) endDelim += 1
          lineBuf += text.slice(i, endDelim)
          i = endDelim
          continue
        }
      }

      // \url{...} or \url|...|
      const urlMatch = /^\\url(?=[{\s|!'"`~@#$%^&*()_+=[\];:,.<>?/\\-])/.exec(rest)
      if (urlMatch) {
        let p = i + 4
        while (p < text.length && (text[p] === ' ' || text[p] === '\t')) p += 1
        if (text[p] === '{') {
          const endPos = readBalancedGroupEnd(text, p)
          const seg = lineBuf + text.slice(i, endPos)
          const lastNl = Math.max(seg.lastIndexOf('\n'), seg.lastIndexOf('\r'))
          if (lastNl >= 0) {
            out.push(seg.slice(0, lastNl + 1))
            lineBuf = seg.slice(lastNl + 1)
          } else {
            lineBuf = seg
          }
          i = endPos
          continue
        } else if (p < text.length && text[p] !== '\r' && text[p] !== '\n') {
          const delim = text[p]
          let endDelim = p + 1
          while (
            endDelim < text.length &&
            text[endDelim] !== delim &&
            text[endDelim] !== '\r' &&
            text[endDelim] !== '\n'
          ) {
            endDelim += 1
          }
          if (endDelim < text.length && text[endDelim] === delim) endDelim += 1
          lineBuf += text.slice(i, endDelim)
          i = endDelim
          continue
        }
      }

      // \href[opts]{url} -> preserve URL argument verbatim
      const hrefMatch = /^\\href(?=[{\s[])/.exec(rest)
      if (hrefMatch) {
        let p = i + 5
        while (p < text.length && (text[p] === ' ' || text[p] === '\t')) p += 1
        if (text[p] === '[') {
          const closeBracket = text.indexOf(']', p + 1)
          if (closeBracket !== -1) {
            p = closeBracket + 1
            while (p < text.length && (text[p] === ' ' || text[p] === '\t')) p += 1
          }
        }
        if (text[p] === '{') {
          const endPos = readBalancedGroupEnd(text, p)
          const seg = lineBuf + text.slice(i, endPos)
          const lastNl = Math.max(seg.lastIndexOf('\n'), seg.lastIndexOf('\r'))
          if (lastNl >= 0) {
            out.push(seg.slice(0, lastNl + 1))
            lineBuf = seg.slice(lastNl + 1)
          } else {
            lineBuf = seg
          }
          i = endPos
          continue
        }
      }

      // \begin{verbatim|verbatim*|lstlisting|minted|comment}
      const envMatch = /^\\begin\s*\{\s*(verbatim\*?|lstlisting|minted|comment)\s*\}/.exec(rest)
      if (envMatch) {
        lineBuf += envMatch[0]
        i += envMatch[0].length
        verbatimEnv = envMatch[1]
        continue
      }

      // Control sequence or escaped character
      if (i + 1 < text.length) {
        if (/[A-Za-z]/.test(text[i + 1])) {
          let endCmd = i + 1
          while (endCmd < text.length && /[A-Za-z]/.test(text[endCmd])) endCmd += 1
          lineBuf += text.slice(i, endCmd)
          i = endCmd
          continue
        }
        lineBuf += text.slice(i, i + 2)
        i += 2
        continue
      }
    }

    lineBuf += ch
    i += 1
  }

  if (lineBuf) out.push(lineBuf)
  return out.join('')
}

export function stripCommentsForParsing(text: string): string {
  return text
    .split(/(\r\n|\n|\r)/)
    .map((part, idx) => {
      if (idx % 2 === 1) return part
      for (let i = 0; i < part.length; i += 1) {
        if (part[i] === '\\') {
          i += 1
          continue
        }
        if (part[i] === '%') {
          return part.slice(0, i)
        }
      }
      return part
    })
    .join('')
}

function extractGraphicsPaths(strippedText: string): string[] {
  const out: string[] = []
  for (const m of strippedText.matchAll(GRAPHICSPATH_RE)) {
    const open = (m.index ?? 0) + m[0].length - 1
    const close = readBalancedGroupEnd(strippedText, open)
    const body = strippedText.slice(open + 1, close > open ? close - 1 : close)
    for (const inner of body.matchAll(/\{([^{}]+)\}/g)) {
      const p = inner[1].trim().replace(/\\/g, '/').replace(/^\/+/, '').replace(/\/+$/, '')
      if (p) out.push(p)
    }
  }
  return out
}

async function listLocalProjectEntries(realProj: string, realOutDir: string | null): Promise<ProjectFileEntry[]> {
  const entries: ProjectFileEntry[] = []
  const visited = new Set<string>([realProj])
  const queue: Array<{ dir: string; relDir: string; depth: number }> = [{ dir: realProj, relDir: '', depth: 0 }]
  let seen = 0

  while (queue.length > 0 && seen < MAX_LIST_ENTRIES) {
    const { dir, relDir, depth } = queue.shift()!
    const items = await fs.readdir(dir, { withFileTypes: true }).catch(() => [])
    items.sort((a, b) => a.name.localeCompare(b.name))
    for (const item of items) {
      if (++seen > MAX_LIST_ENTRIES) break
      if (item.name.startsWith('.') || SKIPPED_LOCAL_DIRS.has(item.name)) continue
      const full = path.join(dir, item.name)
      const rel = relDir ? `${relDir}/${item.name}` : item.name
      if (isSensitiveRelPath(rel) || isReviewSidecarPath(rel)) continue
      const realItem = await fs.realpath(full).catch(() => null)
      if (!realItem || !isInside(realProj, realItem)) continue
      if (realOutDir && (realItem === realOutDir || isInside(realOutDir, realItem))) continue

      if (item.isDirectory()) {
        if (depth < MAX_LIST_DEPTH && !visited.has(realItem)) {
          visited.add(realItem)
          queue.push({ dir: realItem, relDir: rel, depth: depth + 1 })
        }
        continue
      }
      if (!item.isFile()) continue
      const st = await fs.stat(realItem).catch(() => null)
      if (!st || !st.isFile()) continue
      const ext = path.extname(item.name).toLowerCase()
      const category = PROJECT_IMAGE_EXTS.has(ext) ? 'image' : ext === '.bib' ? 'bib' : 'other'
      entries.push({
        rel,
        name: item.name,
        category,
        size: st.size,
        mtimeMs: st.mtimeMs,
        editable: false
      })
    }
  }
  return entries
}

export async function exportProjectBundle(input: ExportProjectBundleInput): Promise<ExportProjectBundleResult> {
  pruneExportCache()
  const warnings: string[] = []
  const isSsh = input.transport.kind === 'ssh'
  const stripComments = input.stripComments === true
  const excludeUnused = input.excludeUnused !== false
  const includeBbl = input.includeBbl !== false

  const pPosix = path.posix
  const realLocalProj = isSsh ? null : await fs.realpath(input.projectDir).catch(() => null)
  const localOutReal = !isSsh && input.outDir ? await fs.realpath(input.outDir).catch(() => path.resolve(input.outDir)) : null
  if (!isSsh && !realLocalProj) {
    return {
      ok: false,
      exportId: '',
      filename: 'submission.zip',
      totalBytes: 0,
      chunks: 0,
      fileCount: 0,
      omittedUnused: [],
      strippedFiles: 0,
      includedBbl: false,
      warnings: ['Workspace root does not exist'],
      message: 'Workspace root does not exist'
    }
  }

  const rootBaseName = isSsh ? pPosix.basename(input.rootFile) : path.basename(input.rootFile)
  const stemRaw = rootBaseName.replace(/\.[^.]+$/, '')
  const safeStem = stemRaw.replace(/[^A-Za-z0-9._-]/g, '-').replace(/^-+|-+$/g, '') || 'submission'
  const filename = `${safeStem}-submission.zip`

  const toRelFromProject = async (absOrRel: string): Promise<string | null> => {
    if (isSsh) {
      const projNorm = pPosix.normalize(input.projectDir).replace(/\/+$/, '') || '/'
      const norm = absOrRel.startsWith('/') ? pPosix.normalize(absOrRel) : pPosix.normalize(pPosix.join(projNorm, absOrRel))
      if (!isInsidePosix(projNorm, norm)) return null
      const rel = pPosix.relative(projNorm, norm)
      return sanitizeZipEntryName(rel)
    }
    const resolved = path.isAbsolute(absOrRel) ? path.resolve(absOrRel) : path.resolve(realLocalProj!, absOrRel)
    const real = await fs.realpath(resolved).catch(() => null)
    if (!real || !isInside(realLocalProj!, real)) return null
    const rel = path.relative(realLocalProj!, real).split(path.sep).join('/')
    return sanitizeZipEntryName(rel)
  }

  const mainRel = await toRelFromProject(input.rootFile)
  if (!mainRel) {
    return {
      ok: false,
      exportId: '',
      filename,
      totalBytes: 0,
      chunks: 0,
      fileCount: 0,
      omittedUnused: [],
      strippedFiles: 0,
      includedBbl: false,
      warnings: ['Main document is outside workspace root or inaccessible'],
      message: 'Main document is outside workspace root'
    }
  }
  const mainDirRel = pPosix.dirname(mainRel) === '.' ? '' : pPosix.dirname(mainRel)

  // Normalized overlay lookup map (by project-relative POSIX path)
  const overlayByRel = new Map<string, string>()
  if (input.overlays) {
    for (const [absPath, text] of input.overlays) {
      const rel = await toRelFromProject(absPath)
      if (rel) overlayByRel.set(rel, text)
      else if (!isSsh && realLocalProj) {
        // Handle unsaved files that may not exist on disk yet
        const lexRel = path.relative(input.projectDir, absPath).split(path.sep).join('/')
        const cleanLex = sanitizeZipEntryName(lexRel)
        if (cleanLex) overlayByRel.set(cleanLex, text)
      }
    }
  }

  // List project files (for containment checks, extensionless figure resolution, and unused image detection)
  let projectFiles: ProjectFileEntry[] = []
  if (isSsh && input.transport.execHelper) {
    const listed = await input.transport
      .execHelper<{ files?: ProjectFileEntry[] }>('list_files', { workspaceRoot: input.projectDir })
      .catch(() => ({ files: [] as ProjectFileEntry[] }))
    projectFiles = (listed.files ?? []).filter((f) => sanitizeZipEntryName(f.rel) !== null)
  } else if (realLocalProj) {
    projectFiles = await listLocalProjectEntries(realLocalProj, localOutReal)
  }
  const projectFileMap = new Map<string, ProjectFileEntry>(projectFiles.map((f) => [f.rel, f]))

  const readTextRel = async (rel: string): Promise<{ text: string; mtimeMs: number } | null> => {
    const cleanRel = sanitizeZipEntryName(rel)
    if (!cleanRel) return null
    if (overlayByRel.has(cleanRel)) {
      return { text: overlayByRel.get(cleanRel)!, mtimeMs: Date.now() }
    }
    if (isSsh && input.transport.execHelper) {
      const res = await input.transport
        .execHelper<{ ok?: boolean; text?: string; mtimeMs?: number }>('read_file', {
          workspaceRoot: input.projectDir,
          rel: cleanRel,
          maxBytes: MAX_TEXT_FILE_BYTES
        })
        .catch(() => null)
      if (res?.ok && typeof res.text === 'string') {
        return { text: res.text, mtimeMs: Number(res.mtimeMs ?? Date.now()) }
      }
      return null
    }
    if (!realLocalProj) return null
    const abs = path.resolve(realLocalProj, ...cleanRel.split('/'))
    const real = await fs.realpath(abs).catch(() => null)
    if (!real || !isInside(realLocalProj, real)) {
      warnings.push(`Skipped file outside workspace root: ${cleanRel}`)
      return null
    }
    const st = await fs.stat(real).catch(() => null)
    if (!st || !st.isFile() || st.size > MAX_TEXT_FILE_BYTES) return null
    const buf = await fs.readFile(real).catch(() => null)
    if (!buf || buf.includes(0)) return null
    return { text: buf.toString('utf8'), mtimeMs: st.mtimeMs }
  }

  const readBinaryRel = async (rel: string): Promise<{ data: Buffer; mtimeMs: number } | null> => {
    const cleanRel = sanitizeZipEntryName(rel)
    if (!cleanRel) return null
    if (isSsh && input.transport.execHelper) {
      const chunks: Buffer[] = []
      let offset = 0
      let totalSize = 0
      let mtimeMs = Date.now()
      for (;;) {
        const res = await input.transport
          .execHelper<{
            ok?: boolean
            found?: boolean
            size?: number
            mtimeMs?: number
            data?: string
            next?: number | null
          }>('read_binary', {
            workspaceRoot: input.projectDir,
            texDirRel: '',
            ref: cleanRel,
            graphicsPath: [],
            offset,
            chunkBytes: READ_CHUNK_BYTES,
            drawPdf: false,
            rawBytes: true
          })
          .catch(() => null)
        if (!res || res.found === false) return null
        if (typeof res.mtimeMs === 'number') mtimeMs = res.mtimeMs
        const buf = res.data ? Buffer.from(res.data, 'base64') : Buffer.alloc(0)
        if (offset === 0 && buf.length === 0 && (res.size ?? 0) > 0) {
          warnings.push(`Remote binary figure could not be transferred (size ${res.size}): ${cleanRel}`)
          return null
        }
        totalSize += buf.length
        if (totalSize > MAX_BUNDLE_BYTES) {
          throw Object.assign(new Error(`${cleanRel} exceeds the 60 MiB bundle limit`), { code: 'too_large' })
        }
        chunks.push(buf)
        if (res.next === null || res.next === undefined || res.next <= offset) break
        offset = res.next
      }
      return { data: Buffer.concat(chunks), mtimeMs }
    }
    if (!realLocalProj) return null
    const abs = path.resolve(realLocalProj, ...cleanRel.split('/'))
    const real = await fs.realpath(abs).catch(() => null)
    if (!real || !isInside(realLocalProj, real)) {
      warnings.push(`Skipped file outside workspace root: ${cleanRel}`)
      return null
    }
    const st = await fs.stat(real).catch(() => null)
    if (!st || !st.isFile()) return null
    if (st.size > MAX_BUNDLE_BYTES) {
      throw Object.assign(new Error(`${cleanRel} exceeds the 60 MiB bundle limit`), { code: 'too_large' })
    }
    const data = await fs.readFile(real).catch(() => null)
    if (!data) return null
    return { data, mtimeMs: st.mtimeMs }
  }

  const resolveCandidateRel = async (baseDirRel: string, refRaw: string, defaultExts: readonly string[]): Promise<string | null> => {
    const ref = refRaw.trim().replace(/\\/g, '/')
    if (!ref || /#\d/.test(ref) || ref.startsWith('/') || /^[A-Za-z]:/.test(ref) || /^[a-z][a-z0-9+.-]*:\/\//i.test(ref)) {
      return null
    }
    const tryNames = pPosix.extname(ref) ? [ref] : [ref, ...defaultExts.map((ext) => `${ref}${ext}`)]
    const bases = baseDirRel ? [baseDirRel, mainDirRel, ''] : [mainDirRel, '']
    const uniqueBases = [...new Set(bases)]

    for (const base of uniqueBases) {
      for (const name of tryNames) {
        const joined = base ? pPosix.normalize(pPosix.join(base, name)) : pPosix.normalize(name)
        const clean = sanitizeZipEntryName(joined)
        if (!clean) continue
        if (overlayByRel.has(clean)) return clean
        if (projectFileMap.has(clean)) return clean
        if (!isSsh && realLocalProj) {
          const abs = path.resolve(realLocalProj, ...clean.split('/'))
          const real = await fs.realpath(abs).catch(() => null)
          if (!real) continue
          if (!isInside(realLocalProj, real)) {
            warnings.push(`Blocked symlink escaping project directory: ${clean}`)
            continue
          }
          const st = await fs.stat(real).catch(() => null)
          if (st?.isFile()) {
            const actualRel = sanitizeZipEntryName(path.relative(realLocalProj, real).split(path.sep).join('/'))
            if (actualRel) return actualRel
          }
        }
      }
    }
    return null
  }

  const bundleFiles = new Map<string, { data: Buffer; mtimeMs: number; isTex?: boolean }>()
  const visitedTex = new Set<string>()
  const graphicsPaths: string[] = []
  const referencedImages = new Set<string>()
  const pendingGraphicsRefs: Array<{ texDirRel: string; ref: string }> = []
  let strippedFiles = 0
  let cumulativeBytes = 0

  const addBundleEntry = (rel: string, data: Buffer, mtimeMs: number, isTex = false): boolean => {
    const clean = sanitizeZipEntryName(rel)
    if (!clean) return false
    if (bundleFiles.has(clean)) return true
    if (cumulativeBytes + data.length > MAX_BUNDLE_BYTES * 2) return false
    cumulativeBytes += data.length
    bundleFiles.set(clean, { data, mtimeMs, isTex })
    return true
  }

  const walkTexOrStyle = async (rel: string, depth: number): Promise<void> => {
    if (visitedTex.has(rel) || visitedTex.size >= MAX_WALK_FILES || depth > MAX_WALK_DEPTH) return
    visitedTex.add(rel)
    const loaded = await readTextRel(rel)
    if (!loaded) return

    const isTex = /\.(?:tex|ltx|latex)$/i.test(rel)
    let textOut = loaded.text
    if (isTex && stripComments) {
      const strippedOut = stripLatexComments(loaded.text)
      if (strippedOut !== loaded.text) strippedFiles += 1
      textOut = strippedOut
    }
    addBundleEntry(rel, Buffer.from(textOut, 'utf8'), loaded.mtimeMs, isTex)

    const dirRel = pPosix.dirname(rel) === '.' ? '' : pPosix.dirname(rel)
    const stripped = stripCommentsForParsing(loaded.text)
    graphicsPaths.push(...extractGraphicsPaths(stripped))

    // Follow \input, \include, \subfile, \InputIfFileExists
    for (const m of stripped.matchAll(INCLUDE_CMD_RE)) {
      for (const rawName of m[2].split(',')) {
        const targetRel = await resolveCandidateRel(dirRel, rawName, ['.tex', '.ltx', '.latex'])
        if (targetRel) await walkTexOrStyle(targetRel, depth + 1)
      }
    }

    // Follow \import{dir}{file} / \subimport{dir}{file}
    for (const m of stripped.matchAll(IMPORT_CMD_RE)) {
      const importBase = m[1].trim().replace(/\\/g, '/')
      const subDir = importBase ? pPosix.normalize(pPosix.join(dirRel, importBase)) : dirRel
      const targetRel = await resolveCandidateRel(subDir, m[2], ['.tex', '.ltx', '.latex'])
      if (targetRel) await walkTexOrStyle(targetRel, depth + 1)
    }

    // Follow local .cls / .sty / .bst / .bib
    for (const m of stripped.matchAll(DOCCLASS_RE)) {
      for (const cls of m[1].split(',')) {
        const targetRel = await resolveCandidateRel(dirRel, cls, ['.cls'])
        if (targetRel) await walkTexOrStyle(targetRel, depth + 1)
      }
    }
    for (const m of stripped.matchAll(LOADCLASS_RE)) {
      for (const cls of m[1].split(',')) {
        const targetRel = await resolveCandidateRel(dirRel, cls, ['.cls'])
        if (targetRel) await walkTexOrStyle(targetRel, depth + 1)
      }
    }
    for (const m of stripped.matchAll(PACKAGE_RE)) {
      for (const pkg of m[1].split(',')) {
        const targetRel = await resolveCandidateRel(dirRel, pkg, ['.sty'])
        if (targetRel) await walkTexOrStyle(targetRel, depth + 1)
      }
    }
    for (const m of stripped.matchAll(BIBSTYLE_RE)) {
      for (const bst of m[1].split(',')) {
        const targetRel = await resolveCandidateRel(dirRel, bst, ['.bst'])
        if (targetRel) {
          const loadedBst = await readTextRel(targetRel)
          if (loadedBst) addBundleEntry(targetRel, Buffer.from(loadedBst.text, 'utf8'), loadedBst.mtimeMs)
        }
      }
    }
    for (const m of stripped.matchAll(BIBLIOGRAPHY_RE)) {
      for (const bib of m[1].split(',')) {
        const targetRel = await resolveCandidateRel(dirRel, bib, ['.bib'])
        if (targetRel) {
          const loadedBib = await readTextRel(targetRel)
          if (loadedBib) addBundleEntry(targetRel, Buffer.from(loadedBib.text, 'utf8'), loadedBib.mtimeMs)
        }
      }
    }
    for (const m of stripped.matchAll(ADDBIB_RE)) {
      const targetRel = await resolveCandidateRel(dirRel, m[1], ['.bib'])
      if (targetRel) {
        const loadedBib = await readTextRel(targetRel)
        if (loadedBib) addBundleEntry(targetRel, Buffer.from(loadedBib.text, 'utf8'), loadedBib.mtimeMs)
      }
    }
    for (const m of stripped.matchAll(INCLUDEGRAPHICS_RE)) {
      const ref = m[1].trim()
      if (ref && !/#\d/.test(ref)) {
        pendingGraphicsRefs.push({ texDirRel: dirRel, ref })
      }
    }

    // Check Live Results Bridge data file if referenced via % !LUMEN results = ...
    const resultsMatch = RESULTS_MAGIC_RE.exec(loaded.text)
    if (resultsMatch) {
      let rawRes = resultsMatch[1].trim()
      if ((rawRes.startsWith('"') && rawRes.endsWith('"')) || (rawRes.startsWith("'") && rawRes.endsWith("'"))) {
        rawRes = rawRes.slice(1, -1).trim()
      }
      const resRel = await resolveCandidateRel(dirRel, rawRes, [])
      if (resRel) {
        const loadedRes = await readTextRel(resRel)
        if (loadedRes) addBundleEntry(resRel, Buffer.from(loadedRes.text, 'utf8'), loadedRes.mtimeMs)
      }
    }
  }

  await walkTexOrStyle(mainRel, 0)

  // Resolve \includegraphics using collected \graphicspath + extensionless fallback
  const uniqueGraphicsPaths = [...new Set(graphicsPaths)]
  const resolveGraphicRel = async (texDirRel: string, refRaw: string): Promise<string | null> => {
    const ref = refRaw.trim().replace(/\\/g, '/')
    if (!ref || ref.startsWith('/') || /^[A-Za-z]:/.test(ref) || /^[a-z][a-z0-9+.-]*:\/\//i.test(ref)) {
      return null
    }
    const candidateDirs: string[] = [texDirRel, mainDirRel, '']
    for (const gp of uniqueGraphicsPaths) {
      if (texDirRel) candidateDirs.push(pPosix.normalize(pPosix.join(texDirRel, gp)))
      if (mainDirRel && mainDirRel !== texDirRel) candidateDirs.push(pPosix.normalize(pPosix.join(mainDirRel, gp)))
      candidateDirs.push(gp)
    }
    const seenDirs = new Set<string>()
    const hasExt = /\.[A-Za-z0-9]{1,8}$/.test(ref)
    const names = hasExt
      ? [ref]
      : [ref, ...GRAPHIC_EXTS.map((ext) => `${ref}${ext}`), ...GRAPHIC_EXTS.map((ext) => `${ref}${ext.toUpperCase()}`)]

    for (const dir of candidateDirs) {
      const normDir = dir === '.' ? '' : dir
      if (seenDirs.has(normDir)) continue
      seenDirs.add(normDir)
      for (const name of names) {
        const joined = normDir ? pPosix.normalize(pPosix.join(normDir, name)) : pPosix.normalize(name)
        const clean = sanitizeZipEntryName(joined)
        if (!clean) continue
        if (projectFileMap.has(clean)) return clean
        if (!isSsh && realLocalProj) {
          const abs = path.resolve(realLocalProj, ...clean.split('/'))
          const real = await fs.realpath(abs).catch(() => null)
          if (!real) continue
          if (!isInside(realLocalProj, real)) {
            warnings.push(`Blocked image symlink escaping project directory: ${clean}`)
            continue
          }
          const st = await fs.stat(real).catch(() => null)
          if (st?.isFile()) {
            const actualRel = sanitizeZipEntryName(path.relative(realLocalProj, real).split(path.sep).join('/'))
            if (actualRel) return actualRel
          }
        }
      }
    }
    return null
  }

  for (const { texDirRel, ref } of pendingGraphicsRefs) {
    const matched = await resolveGraphicRel(texDirRel, ref)
    if (matched) {
      referencedImages.add(matched)
    } else {
      warnings.push(`Referenced graphic not found in workspace: ${ref}`)
    }
  }

  // Add referenced images (or all images when excludeUnused === false)
  const ownPdfRel = mainDirRel ? `${mainDirRel}/${stemRaw}.pdf` : `${stemRaw}.pdf`
  const omittedUnused: string[] = []
  const allProjectImages = projectFiles
    .filter((f) => PROJECT_IMAGE_EXTS.has(path.posix.extname(f.rel).toLowerCase()) && f.rel !== ownPdfRel)
    .map((f) => f.rel)

  const imagesToInclude = new Set<string>(referencedImages)
  for (const imgRel of allProjectImages) {
    if (referencedImages.has(imgRel)) continue
    if (excludeUnused) {
      omittedUnused.push(imgRel)
    } else {
      imagesToInclude.add(imgRel)
    }
  }
  omittedUnused.sort()

  for (const imgRel of [...imagesToInclude].sort()) {
    try {
      const bin = await readBinaryRel(imgRel)
      if (bin) {
        addBundleEntry(imgRel, bin.data, bin.mtimeMs)
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      return {
        ok: false,
        exportId: '',
        filename,
        totalBytes: 0,
        chunks: 0,
        fileCount: 0,
        omittedUnused,
        strippedFiles,
        includedBbl: false,
        warnings,
        message: msg
      }
    }
  }

  // Retrieve compiled .bbl from local or SSH outDir and place beside main.tex inside archive
  let includedBbl = false
  if (includeBbl) {
    const bblName = `${stemRaw}.bbl`
    const bblDestRel = sanitizeZipEntryName(mainDirRel ? `${mainDirRel}/${bblName}` : bblName)
    let bblBuf: Buffer | null = null
    let bblMtime = Date.now()
    if (isSsh && input.transport.execHelper) {
      const hostKey = input.hostKey ?? input.workspace?.hostId ?? 'ssh'
      let outDirRel = typeof input.outSetting === 'string' ? input.outSetting.trim() : ''
      if (!outDirRel && input.outDir) {
        const rawOut = input.outDir.trim().replace(/\\/g, '/')
        if (rawOut && !rawOut.startsWith('/') && !rawOut.startsWith('~') && !/^[A-Za-z]:/.test(rawOut)) {
          outDirRel = rawOut
        } else if (rawOut.startsWith('/')) {
          const projNorm = pPosix.normalize(input.projectDir).replace(/\/+$/, '') || '/'
          const outNorm = pPosix.normalize(rawOut)
          if (isInsidePosix(projNorm, outNorm)) {
            const mainDirAbs = mainDirRel ? pPosix.join(projNorm, mainDirRel) : projNorm
            outDirRel = pPosix.relative(mainDirAbs, outNorm) || '.'
          }
        }
      }
      const bblRes = await input.transport
        .execHelper<{ ok?: boolean; found?: boolean; text?: string; dataB64?: string; mtimeMs?: number }>('read_out_bbl', {
          workspaceRoot: input.projectDir,
          mainTexRel: mainRel,
          hostKey,
          outDirRel,
          bblName
        })
        .catch(() => null)
      if (bblRes?.ok && bblRes.found !== false) {
        if (typeof bblRes.dataB64 === 'string') {
          bblBuf = Buffer.from(bblRes.dataB64, 'base64')
        } else if (typeof bblRes.text === 'string') {
          bblBuf = Buffer.from(bblRes.text, 'utf8')
        }
        if (typeof bblRes.mtimeMs === 'number') bblMtime = bblRes.mtimeMs
      }
    } else if (realLocalProj) {
      const cacheRootBase = input.cacheRoot ?? LUMEN_CACHE_ROOT
      const realCacheRoot = await fs.realpath(cacheRootBase).catch(() => path.resolve(cacheRootBase))
      const readContainedBbl = async (candPath: string, containmentRoot: string, checkProjSensitive: boolean): Promise<{ data: Buffer; mtimeMs: number } | null> => {
        const real = await fs.realpath(candPath).catch(() => null)
        if (!real || !isInside(containmentRoot, real)) return null
        if (checkProjSensitive) {
          if (!isInside(realLocalProj, real)) return null
          const relFromProj = path.relative(realLocalProj, real).split(path.sep).join('/')
          if (!sanitizeZipEntryName(relFromProj)) return null
        }
        const st = await fs.stat(real).catch(() => null)
        if (!st?.isFile() || st.size <= 0 || st.size > MAX_TEXT_FILE_BYTES) return null
        const data = await fs.readFile(real).catch(() => null)
        if (!data || data.includes(0)) return null
        return { data, mtimeMs: st.mtimeMs }
      }

      if (input.outDir) {
        const realOut = await fs.realpath(input.outDir).catch(() => null)
        if (realOut) {
          const outInProj = isInside(realLocalProj, realOut)
          const outInCache = isInside(realCacheRoot, realOut)
          if (outInProj || outInCache) {
            const resBbl = await readContainedBbl(path.join(realOut, bblName), realOut, outInProj)
            if (resBbl) {
              bblBuf = resBbl.data
              bblMtime = resBbl.mtimeMs
            }
          }
        }
      }
      if (!bblBuf) {
        const resBbl = await readContainedBbl(path.join(path.dirname(input.rootFile), bblName), realLocalProj, true)
        if (resBbl) {
          bblBuf = resBbl.data
          bblMtime = resBbl.mtimeMs
        }
      }
    }
    if (bblBuf && bblBuf.length > 0 && bblDestRel) {
      if (cumulativeBytes + bblBuf.length > MAX_BUNDLE_BYTES) {
        warnings.push(`Skipped ${bblDestRel}: exceeds the 60 MiB bundle limit`)
      } else if (addBundleEntry(bblDestRel, bblBuf, bblMtime)) {
        includedBbl = true
      }
    }
  }

  const zipEntries: ZipInputEntry[] = []
  for (const [name, entry] of bundleFiles) {
    zipEntries.push({ name, data: entry.data, mtimeMs: entry.mtimeMs })
  }

  if (zipEntries.length === 0) {
    return {
      ok: false,
      exportId: '',
      filename,
      totalBytes: 0,
      chunks: 0,
      fileCount: 0,
      omittedUnused,
      strippedFiles,
      includedBbl,
      warnings,
      message: 'No project files collected for export'
    }
  }

  const zipBuffer = buildZipArchive(zipEntries)
  if (zipBuffer.length > MAX_BUNDLE_BYTES) {
    return {
      ok: false,
      exportId: '',
      filename,
      totalBytes: zipBuffer.length,
      chunks: 0,
      fileCount: zipEntries.length,
      omittedUnused,
      strippedFiles,
      includedBbl,
      warnings,
      message: `Exported bundle (${(zipBuffer.length / (1024 * 1024)).toFixed(1)} MiB) exceeds the 60 MiB limit`
    }
  }

  const exportId = randomUUID()
  const chunks = Math.max(1, Math.ceil(zipBuffer.length / PDF_CHUNK_BYTES))
  while (exportCache.size >= MAX_EXPORTS) {
    const oldest = exportCache.keys().next().value
    if (!oldest) break
    exportCache.delete(oldest)
  }
  exportCache.set(exportId, {
    id: exportId,
    filename,
    buffer: zipBuffer,
    chunks,
    createdAt: Date.now()
  })

  return {
    ok: true,
    exportId,
    filename,
    totalBytes: zipBuffer.length,
    chunks,
    fileCount: zipEntries.length,
    omittedUnused,
    strippedFiles,
    includedBbl,
    warnings
  }
}
