// SPDX-License-Identifier: MIT
// Portions derived from shakedm100/orca-latex-preview (MIT, © 2026 Shaked M.); modified for Lumen TeX.
import { readFile, stat } from 'node:fs/promises'
import * as path from 'node:path'
import { gunzipSync } from 'node:zlib'
import type { ForwardHit, InverseHit } from '../transport/index'
import { samePath } from './paths'

const SP_PER_BP = 65781.76
const MAX_SYNCTEX_GUNZIP_BYTES = 64 * 1024 * 1024
const RECORD = /^([[(hvxkg$])(\d+),(\d+)(?:,\d+)?:(-?\d+),(-?\d+)(?::(-?\d+)(?:,(-?\d+),(-?\d+))?)?/

export interface SynctexRecord {
  kind: string
  tag: number
  line: number
  x: number
  y: number
  w: number
  h: number
  d: number
}

interface ForwardTagIndex {
  lines: number[]
  byLine: Map<number, Map<number, SynctexRecord[]>>
}

interface PageColumnInfo {
  hasTwoColumns: boolean
  maxPageX: number
  hasRealTextBoxes: boolean
}

export interface ParsedSynctex {
  inputs: Map<number, string>
  pages: Map<number, SynctexRecord[]>
  files?: Map<number, string>
  _forwardIndex?: Map<number, ForwardTagIndex>
  _pageColInfo?: Map<number, PageColumnInfo>
}

interface VisualLine {
  y: number
  x0: number
  x1: number
  h: number
  d: number
  records: SynctexRecord[]
}

export function parseSynctex(text: string): ParsedSynctex {
  const inputs = new Map<number, string>()
  let unit = 1
  let xOffset = 0
  let yOffset = 0
  let magnification = 1000
  const pages = new Map<number, SynctexRecord[]>()
  let page = 0
  let records: SynctexRecord[] | null = null
  for (const line of text.split(/\r?\n/)) {
    if (line.startsWith('Input:')) {
      const match = /^Input:(\d+):(.*)$/.exec(line)
      if (match) inputs.set(Number(match[1]), match[2])
      continue
    }
    if (line.startsWith('{')) {
      page = Number(line.slice(1))
      records = []
      pages.set(page, records)
      continue
    }
    if (line.startsWith('}')) {
      records = null
      continue
    }
    if (!records) {
      if (line.startsWith('Unit:')) unit = Number(line.slice(5)) || 1
      else if (line.startsWith('X Offset:')) xOffset = Number(line.slice(9)) || 0
      else if (line.startsWith('Y Offset:')) yOffset = Number(line.slice(9)) || 0
      else if (line.startsWith('Magnification:')) magnification = Number(line.slice(14)) || 1000
      continue
    }
    const match = RECORD.exec(line)
    if (!match) continue
    const factor = (unit * magnification) / 1000 / SP_PER_BP
    records.push({
      kind: match[1],
      tag: Number(match[2]),
      line: Number(match[3]),
      x: (Number(match[4]) + xOffset) * factor,
      y: (Number(match[5]) + yOffset) * factor,
      w: match[6] !== undefined ? Number(match[6]) * factor : 0,
      h: match[7] !== undefined ? Number(match[7]) * factor : 0,
      d: match[8] !== undefined ? Number(match[8]) * factor : 0
    })
  }
  return { inputs, pages }
}

export function visualLines(records: SynctexRecord[]): VisualLine[] {
  const lines: VisualLine[] = []
  const buckets = new Map<number, VisualLine[]>()
  for (const record of records) {
    if (record.kind === '[' || record.kind === 'v') continue
    const bucket = Math.round(record.y * 2)
    let line: VisualLine | undefined
    for (let b = bucket - 1; b <= bucket + 1 && !line; b += 1) {
      const list = buckets.get(b)
      if (!list) continue
      line = list.find((candidate) => Math.abs(candidate.y - record.y) < 0.5)
    }
    if (!line) {
      line = { y: record.y, x0: Infinity, x1: -Infinity, h: 0, d: 0, records: [] }
      lines.push(line)
      const list = buckets.get(bucket)
      if (list) list.push(line)
      else buckets.set(bucket, [line])
    }
    line.records.push(record)
    line.x0 = Math.min(line.x0, record.x)
    line.x1 = Math.max(line.x1, record.x + (record.w || 0))
    if (record.kind === '(' || record.kind === 'h') {
      line.h = Math.max(line.h, record.h)
      line.d = Math.max(line.d, record.d)
    }
  }
  for (const line of lines) {
    if (!line.h) line.h = 8
    if (!line.d) line.d = 2.5
  }
  return lines
}

function getForwardIndex(data: ParsedSynctex): Map<number, ForwardTagIndex> {
  if (data._forwardIndex) return data._forwardIndex
  const byTag = new Map<number, ForwardTagIndex>()
  for (const [page, records] of data.pages) {
    for (const record of records) {
      if (record.kind === '[' || record.kind === 'v') continue
      let tagIdx = byTag.get(record.tag)
      if (!tagIdx) {
        tagIdx = { lines: [], byLine: new Map() }
        byTag.set(record.tag, tagIdx)
      }
      let pageMap = tagIdx.byLine.get(record.line)
      if (!pageMap) {
        pageMap = new Map()
        tagIdx.byLine.set(record.line, pageMap)
        tagIdx.lines.push(record.line)
      }
      let list = pageMap.get(page)
      if (!list) {
        list = []
        pageMap.set(page, list)
      }
      list.push(record)
    }
  }
  for (const tagIdx of byTag.values()) {
    tagIdx.lines.sort((a, b) => a - b)
  }
  data._forwardIndex = byTag
  return byTag
}

export function forwardOnParsed(data: ParsedSynctex, file: string, line: number, posix: boolean): ForwardHit | null {
  if (!data?.files || !Number.isFinite(line)) return null
  const p = posix ? path.posix : path
  const target = p.normalize(posix ? String(file).replace(/\\/g, '/') : file)
  const tags = [...data.files].filter(([, input]) => samePath(input, target, posix)).map(([tag]) => tag)
  if (tags.length === 0) return null

  const index = getForwardIndex(data)
  let best: { distance: number; page: number; line: number; records: SynctexRecord[] } | null = null

  for (const tag of tags) {
    const tagIdx = index.get(tag)
    if (!tagIdx || tagIdx.lines.length === 0) continue
    const lines = tagIdx.lines
    let lo = 0
    let hi = lines.length
    while (lo < hi) {
      const mid = (lo + hi) >>> 1
      if (lines[mid] < line) lo = mid + 1
      else hi = mid
    }
    const candidates: number[] = []
    if (lo > 0) candidates.push(lines[lo - 1])
    if (lo < lines.length) candidates.push(lines[lo])
    for (const recLine of candidates) {
      const distance = recLine >= line ? recLine - line : (line - recLine) * 1000
      if (best && distance > best.distance) continue
      const pageMap = tagIdx.byLine.get(recLine)!
      for (const [page, recs] of pageMap) {
        if (!best || distance < best.distance || (distance === best.distance && page < best.page)) {
          best = { distance, page, line: recLine, records: recs }
        } else if (distance === best.distance && page === best.page) {
          best.records = [...best.records, ...recs]
        }
      }
    }
  }

  if (!best) return null
  const boxes = visualLines(best.records)
    .sort((a, b) => a.y - b.y)
    .slice(0, 12)
    .map((strip) => ({
      x: strip.x0,
      y: strip.y - strip.h,
      w: Math.max(12, strip.x1 - strip.x0),
      h: strip.h + strip.d
    }))
  return { page: best.page, line: best.line, boxes }
}

function getPageColumnInfo(data: ParsedSynctex, page: number, records: SynctexRecord[]): PageColumnInfo {
  if (!data._pageColInfo) data._pageColInfo = new Map()
  const cached = data._pageColInfo.get(page)
  if (cached) return cached

  let maxBoxX = 0
  let maxAnyX = 0
  let hasRealTextBoxes = false
  for (const r of records) {
    if (r.kind === '[' || r.kind === 'v') continue
    const rx1 = r.x + Math.max(0, r.w)
    if (rx1 > maxAnyX) maxAnyX = rx1
    if (r.kind === 'h' || r.kind === '(') {
      if (rx1 > maxBoxX) maxBoxX = rx1
      if (r.w >= 18) hasRealTextBoxes = true
    } else if (r.kind !== 'k' && r.kind !== 'g' && r.w >= 18) {
      hasRealTextBoxes = true
    }
  }
  const maxPageX = maxBoxX > 0 ? maxBoxX : maxAnyX
  let hasLeftCol = false
  let hasRightCol = false
  if (maxPageX > 200) {
    const mid = maxPageX * 0.52
    for (const r of records) {
      if (r.kind === '[' || r.kind === 'v' || r.kind === 'k' || r.kind === 'g' || r.w < 30) continue
      const rx0 = r.x
      const rx1 = r.x + r.w
      if (rx1 <= mid && rx0 >= 40) hasLeftCol = true
      if (rx0 >= maxPageX * 0.45 && r.w <= maxPageX * 0.55) hasRightCol = true
      if (hasLeftCol && hasRightCol) break
    }
  }
  const info: PageColumnInfo = {
    hasTwoColumns: hasLeftCol && hasRightCol,
    maxPageX,
    hasRealTextBoxes
  }
  data._pageColInfo.set(page, info)
  return info
}

export function inverseOnParsed(data: ParsedSynctex | null, page: number, x: number, y: number): InverseHit | null {
  const records = data?.pages.get(page)
  if (!records || records.length === 0 || !data?.files) return null

  const pool = records.filter((r) => r.kind !== '[' && r.kind !== 'v')
  const candidates = pool.length > 0 ? pool : records
  const colInfo = getPageColumnInfo(data, page, candidates)

  interface ScoredCandidate {
    record: SynctexRecord
    tier: number
    tallPenalty: number
    nonTexPenalty: number
    area: number
    dx: number
    dy: number
  }

  let best: ScoredCandidate | null = null

  const isBetter = (a: ScoredCandidate, b: ScoredCandidate): boolean => {
    if (a.tier !== b.tier) return a.tier < b.tier
    if (a.tallPenalty !== b.tallPenalty) return a.tallPenalty < b.tallPenalty
    if (a.tier === 0) {
      if (a.nonTexPenalty !== b.nonTexPenalty) return a.nonTexPenalty < b.nonTexPenalty
      if (Math.abs(a.area - b.area) > 1e-6) return a.area < b.area
      return a.dy + a.dx < b.dy + b.dx
    }
    if (a.tier === 1 || a.tier === 2) {
      if (Math.abs(a.dy - b.dy) > 0.5) return a.dy < b.dy
      if (a.nonTexPenalty !== b.nonTexPenalty) return a.nonTexPenalty < b.nonTexPenalty
      if (Math.abs(a.area - b.area) > 1e-6) return a.area < b.area
      return a.dx < b.dx
    }
    const distA = a.dy * 4 + a.dx
    const distB = b.dy * 4 + b.dx
    if (Math.abs(distA - distB) > 0.5) return distA < distB
    if (a.nonTexPenalty !== b.nonTexPenalty) return a.nonTexPenalty < b.nonTexPenalty
    return a.area < b.area
  }

  const wideThreshold = colInfo.maxPageX * 0.65
  const measured = candidates.map((record) => {
    const rw = record.w > 0 ? record.w : 0
    const rh = record.h > 0 ? record.h : 8
    const rd = record.d > 0 ? record.d : 2.5
    const rx0 = record.x
    const rx1 = rx0 + rw
    const ry0 = record.y - rh
    const ry1 = record.y + rd
    const height = rh + rd

    const dx = rw > 0 ? (x < rx0 ? rx0 - x : x > rx1 ? x - rx1 : 0) : Math.abs(x - rx0)
    const dy = y < ry0 ? ry0 - y : y > ry1 ? y - ry1 : 0

    const isRealBox = rw > 0
    const isMarginNoise = colInfo.hasRealTextBoxes && rw > 0 && rw < 18 && rx1 < 48
    return { record, rw, height, dx, dy, isRealBox, isMarginNoise }
  })

  let minInnerRw = Infinity
  if (!colInfo.hasTwoColumns) {
    for (const inner of measured) {
      if (!inner.isMarginNoise && inner.record.kind !== 'k' && inner.dy <= 14 && inner.dx <= 64) {
        if (inner.rw < minInnerRw) minInnerRw = inner.rw
      }
    }
  }

  for (const m of measured) {
    const isWideCandidate = m.isRealBox && m.rw > wideThreshold
    const hasFinerInner = isWideCandidate && !colInfo.hasTwoColumns && minInnerRw < m.rw * 0.65
    const isWideWrapper = isWideCandidate && (colInfo.hasTwoColumns || hasFinerInner)
    const inX = m.dx <= 4
    const inY = m.dy <= 4

    let tier = 6
    if (!isWideWrapper) {
      if (inX && inY && m.isRealBox && !m.isMarginNoise) tier = 0
      else if (inX && m.dy <= 14 && m.isRealBox && !m.isMarginNoise) tier = 1
      else if (inX && m.isRealBox && !m.isMarginNoise) tier = 2
      else if (inY && m.dx <= 36 && !m.isMarginNoise) tier = 3
      else if (inX && m.dy <= 14 && !m.isMarginNoise) tier = 4
      else if (inY && m.isRealBox && !m.isMarginNoise) tier = 4
      else tier = 5
    }

    const mappedFile = data.files.get(m.record.tag) ?? ''
    const isTex = /\.(?:tex|ltx|latex)$/i.test(mappedFile)
    const cand: ScoredCandidate = {
      record: m.record,
      tier,
      tallPenalty: m.height > 30 ? 1 : 0,
      nonTexPenalty: isTex ? 0 : 1,
      area: (m.rw > 0 ? m.rw : 1) * m.height,
      dx: m.dx,
      dy: m.dy
    }

    if (!best || isBetter(cand, best)) {
      best = cand
    }
  }

  if (!best) return null
  return { file: data.files.get(best.record.tag) ?? null, line: best.record.line }
}

function resolveBatchTargetFile(
  data: ParsedSynctex,
  projectDir: string,
  targetFile: string | undefined,
  defaultFile: string | undefined,
  posix: boolean
): string | null {
  const p = posix ? path.posix : path
  const raw = targetFile ?? defaultFile
  if (raw) {
    const clean = posix ? String(raw).replace(/\\/g, '/') : raw
    return p.isAbsolute(clean) ? p.normalize(clean) : p.resolve(projectDir, clean)
  }
  if (data.files) {
    for (const [, mapped] of data.files) {
      if (mapped.endsWith('.tex')) return mapped
    }
  }
  return null
}

export function syncForwardBatchOnParsed(
  data: ParsedSynctex | null,
  projectDir: string,
  targets: ReadonlyArray<{ file?: string; line: number }>,
  { defaultFile, posix = false }: { defaultFile?: string; posix?: boolean } = {}
): Array<ForwardHit | null> {
  if (targets.length === 0) return []
  if (!data?.files) return targets.map(() => null)
  return targets.map((t) => {
    const resolved = resolveBatchTargetFile(data, projectDir, t.file, defaultFile, posix)
    if (!resolved) return null
    return forwardOnParsed(data, resolved, Number(t.line), posix)
  })
}

function buildSynctexAccessors(
  loadData: () => Promise<ParsedSynctex | null>,
  posix: boolean,
  defaultRootDir: string
): {
  forward(file: string, line: number): Promise<ForwardHit | null>
  forwardBatch(targets: ReadonlyArray<{ file?: string; line: number }>, defaultFile?: string): Promise<Array<ForwardHit | null>>
  inverse(page: number, x: number, y: number): Promise<InverseHit | null>
} {
  return {
    async forward(file: string, line: number): Promise<ForwardHit | null> {
      const data = await loadData()
      if (!data) return null
      return forwardOnParsed(data, file, line, posix)
    },
    async forwardBatch(
      targets: ReadonlyArray<{ file?: string; line: number }>,
      defaultFile?: string
    ): Promise<Array<ForwardHit | null>> {
      if (targets.length === 0) return []
      const data = await loadData()
      return syncForwardBatchOnParsed(data, defaultRootDir, targets, { defaultFile, posix })
    },
    async inverse(page: number, x: number, y: number): Promise<InverseHit | null> {
      const data = await loadData()
      return inverseOnParsed(data, page, x, y)
    }
  }
}

function mapInputs(
  data: ParsedSynctex,
  rootDir: string,
  overlayDir: string | undefined,
  posix: boolean,
  workDir?: string,
  projectDir?: string,
  workBaseDir?: string,
  overlayBaseDir?: string
): ParsedSynctex {
  const p = posix ? path.posix : path
  const sep = posix ? '/' : path.sep
  const toProject = (input: string) => {
    let file = p.isAbsolute(input) ? input : p.resolve(rootDir, input)
    file = p.normalize(file)
    if (workDir && (file === workDir || file.startsWith(workDir + sep))) {
      file = p.join(rootDir, p.relative(workDir, file))
    } else if (workBaseDir && projectDir && (file === workBaseDir || file.startsWith(workBaseDir + sep))) {
      file = p.join(projectDir, p.relative(workBaseDir, file))
    } else if (overlayDir && (file === overlayDir || file.startsWith(overlayDir + sep))) {
      file = p.join(rootDir, p.relative(overlayDir, file))
    } else if (overlayBaseDir && projectDir && (file === overlayBaseDir || file.startsWith(overlayBaseDir + sep))) {
      file = p.join(projectDir, p.relative(overlayBaseDir, file))
    }
    if (!p.extname(file)) file += '.tex'
    return file
  }
  data.files = new Map([...data.inputs].map(([tag, input]) => [tag, toProject(input)]))
  return data
}

export function createSynctex({
  synctexPath,
  rootDir,
  overlayDir,
  workDir,
  projectDir,
  workBaseDir,
  overlayBaseDir
}: {
  synctexPath: string
  rootDir: string
  overlayDir?: string
  workDir?: string
  projectDir?: string
  workBaseDir?: string
  overlayBaseDir?: string
}) {
  let cached: { mtime: number; data: ParsedSynctex } | null = null

  async function load(): Promise<ParsedSynctex | null> {
    const info = await stat(synctexPath).catch(() => null)
    if (!info) return null
    if (cached && cached.mtime === info.mtimeMs) return cached.data
    try {
      const text = gunzipSync(await readFile(synctexPath), { maxOutputLength: MAX_SYNCTEX_GUNZIP_BYTES }).toString('utf8')
      const data = mapInputs(parseSynctex(text), rootDir, overlayDir, false, workDir, projectDir, workBaseDir, overlayBaseDir)
      cached = { mtime: info.mtimeMs, data }
      return data
    } catch {
      return null
    }
  }

  return buildSynctexAccessors(load, false, rootDir)
}

/** Parses an in-memory `.synctex.gz` buffer (e.g. returned from SshTransport.compileDocument). */
export function createSynctexFromBuffer({
  buffer,
  rootDir,
  overlayDir,
  workDir,
  posix = true
}: {
  buffer: Buffer
  rootDir: string
  overlayDir?: string
  workDir?: string
  posix?: boolean
}) {
  let parsed: ParsedSynctex | null = null
  const load = async (): Promise<ParsedSynctex | null> => {
    if (parsed) return parsed
    try {
      const text = gunzipSync(buffer, { maxOutputLength: MAX_SYNCTEX_GUNZIP_BYTES }).toString('utf8')
      parsed = mapInputs(parseSynctex(text), rootDir, overlayDir, posix, workDir)
      return parsed
    } catch {
      return null
    }
  }
  return buildSynctexAccessors(load, posix, rootDir)
}

/** Runs forward SyncTeX for a batch of targets by reading and parsing `synctexPath` once. */
export async function syncForwardBatch(
  synctexPath: string,
  projectDir: string,
  targets: ReadonlyArray<{ file?: string; line: number }>,
  opts: { rootDir?: string; overlayDir?: string; workDir?: string; defaultFile?: string; posix?: boolean } = {}
): Promise<Array<ForwardHit | null>> {
  if (targets.length === 0) return []
  const rootDir = opts.rootDir ?? projectDir
  const posix = opts.posix ?? false
  try {
    const raw = await readFile(synctexPath)
    const text = gunzipSync(raw, { maxOutputLength: MAX_SYNCTEX_GUNZIP_BYTES }).toString('utf8')
    const data = mapInputs(parseSynctex(text), rootDir, opts.overlayDir, posix, opts.workDir)
    return syncForwardBatchOnParsed(data, rootDir, targets, { defaultFile: opts.defaultFile, posix })
  } catch {
    return targets.map(() => null)
  }
}

/** Runs forward SyncTeX for a batch of targets from an in-memory `.synctex.gz` buffer, parsing once. */
export function syncForwardBufferBatch(
  buffer: Buffer,
  projectDir: string,
  targets: ReadonlyArray<{ file?: string; line: number }>,
  opts: { rootDir?: string; overlayDir?: string; workDir?: string; defaultFile?: string; posix?: boolean } = {}
): Array<ForwardHit | null> {
  if (targets.length === 0) return []
  const rootDir = opts.rootDir ?? projectDir
  const posix = opts.posix ?? true
  try {
    const text = gunzipSync(buffer, { maxOutputLength: MAX_SYNCTEX_GUNZIP_BYTES }).toString('utf8')
    const data = mapInputs(parseSynctex(text), rootDir, opts.overlayDir, posix, opts.workDir)
    return syncForwardBatchOnParsed(data, rootDir, targets, { defaultFile: opts.defaultFile, posix })
  } catch {
    return targets.map(() => null)
  }
}
