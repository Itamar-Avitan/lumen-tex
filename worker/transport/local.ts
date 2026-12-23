// SPDX-License-Identifier: MIT
// Portions derived from shakedm100/orca-latex-preview (MIT, © 2026 Shaked M.); modified for Lumen TeX.
// Local filesystem CompileTransport wrapping worker/tex/* modules.
import { createHash } from 'node:crypto'
import type { Dirent } from 'node:fs'
import { copyFile, lstat, mkdir, readdir, readFile, readlink, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises'
import * as path from 'node:path'
import type { ProjectData } from '../../src/protocol'
import { isReviewSidecarName, isReviewSidecarPath } from '../review/store'
import { compileDocument as localCompileDocument } from '../tex/compile'
import { chooseEngine as localChooseEngine, resolveRoot as localResolveRoot, scanTex } from '../tex/discover'
import { inputsDigest } from '../tex/inputs'
import { createPreambleCache, type PreambleCache } from '../tex/preamble'
import { scanProject as localScanProject } from '../tex/project'
import { createSynctex } from '../tex/synctex'
import { detectTools as localDetectTools, type DetectedTools } from '../tex/tools'
import { injectDraftGraphicx } from './pdf-delta'
import type {
  BuildSynctexState,
  CompileDocumentParams,
  CompileDocumentResult,
  CompileTransport,
  ForwardHit,
  InverseHit,
  WorkspaceEntry
} from './index'

const MAX_TEX_BYTES = 4 * 1024 * 1024
const EXCLUDED_FILES = new Set(['.lumen-review.json', '.lumen-review.json.tmp'])

function mergeOverlays(
  overlays?: Map<string, string>,
  virtualOverlays?: Map<string, string>
): Map<string, string> {
  const merged = new Map<string, string>()
  if (virtualOverlays) {
    for (const [file, text] of virtualOverlays) merged.set(file, text)
  }
  if (overlays) {
    for (const [file, text] of overlays) merged.set(file, text)
  }
  return merged
}

async function computeLocalReviewDigest(projectDir: string): Promise<string> {
  let count = 0
  let maxMtime = 0
  let totalSize = 0
  const legacyPath = path.join(projectDir, '.lumen-review.json')
  const legacyStat = await stat(legacyPath).catch(() => null)
  if (legacyStat && legacyStat.isFile()) {
    count += 1
    maxMtime = Math.max(maxMtime, Math.round(legacyStat.mtimeMs))
    totalSize += legacyStat.size
  }
  const revDir = path.join(projectDir, '.lumen-review')
  const queue = [revDir]
  while (queue.length > 0 && count < 5000) {
    const dir = queue.shift()!
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => [])
    entries.sort((a, b) => a.name.localeCompare(b.name))
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        queue.push(full)
      } else if (entry.isFile() && entry.name.endsWith('.json')) {
        const st = await stat(full).catch(() => null)
        if (!st) continue
        count += 1
        maxMtime = Math.max(maxMtime, Math.round(st.mtimeMs))
        totalSize += st.size
        if (count >= 5000) break
      }
    }
  }
  return `${count}:${maxMtime}:${totalSize}`
}

async function listLocalAgentSuggestions(
  projectDir: string
): Promise<Array<{ name: string; rel: string; size: number; mtimeMs: number }>> {
  const dir = path.join(projectDir, '.lumen', 'agent-suggestions')
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => [])
  const out: Array<{ name: string; rel: string; size: number; mtimeMs: number }> = []
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isFile() || entry.isSymbolicLink()) continue
    if (entry.name.startsWith('.') || !entry.name.endsWith('.json') || entry.name.endsWith('.consumed.json')) continue
    const st = await stat(path.join(dir, entry.name)).catch(() => null)
    if (!st) continue
    out.push({
      name: entry.name,
      rel: `.lumen/agent-suggestions/${entry.name}`,
      size: st.size,
      mtimeMs: st.mtimeMs
    })
  }
  return out
}

function sha256Hex(bufOrText: Buffer | string): string {
  return createHash('sha256').update(bufOrText).digest('hex')
}

function similarity(a: string, b: string): number {
  const left = a.split('\n')
  const rightLines = b.split('\n')
  const right = new Map<string, number>()
  for (const line of rightLines) right.set(line, (right.get(line) ?? 0) + 1)
  let shared = 0
  for (const line of left) {
    const count = right.get(line)
    if (count) {
      shared += 1
      right.set(line, count - 1)
    }
  }
  return shared / Math.max(left.length, rightLines.length, 1)
}

async function syncOverlayDir(
  overlayDir: string,
  rootDir: string,
  mergedOverlays: Map<string, string>
): Promise<{ overlayFiles: string[]; overlayBuffers: Map<string, Buffer> }> {
  const desired = new Map<string, { target: string; buf: Buffer; sha256: string }>()
  let rootReal: string | null = null
  for (const [file, text] of mergedOverlays) {
    let rel = path.relative(rootDir, file)
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
      rootReal ??= await realpath(rootDir).catch(() => path.resolve(rootDir))
      const fileReal = await realpath(file).catch(async () => {
        const dirReal = await realpath(path.dirname(file)).catch(() => null)
        return dirReal ? path.join(dirReal, path.basename(file)) : path.resolve(file)
      })
      rel = path.relative(rootReal, fileReal)
    }
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) continue
    const normRel = rel.split(path.sep).join('/')
    const buf = Buffer.from(text, 'utf8')
    desired.set(normRel, {
      target: path.join(overlayDir, rel),
      buf,
      sha256: sha256Hex(buf)
    })
  }

  await mkdir(overlayDir, { recursive: true })

  // Remove stale overlay files/dirs no longer present in mergedOverlays
  async function pruneDir(dir: string, relPrefix: string): Promise<boolean> {
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => [])
    let hasEntries = false
    const tasks: Array<Promise<void>> = []
    for (const entry of entries) {
      const full = path.join(dir, entry.name)
      const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name
      if (entry.isDirectory() && !entry.isSymbolicLink()) {
        tasks.push(
          pruneDir(full, rel).then(async (nonEmpty) => {
            if (!nonEmpty) {
              await rm(full, { recursive: true, force: true }).catch(() => {})
            } else {
              hasEntries = true
            }
          })
        )
      } else if (!desired.has(rel)) {
        tasks.push(rm(full, { force: true }).catch(() => {}))
      } else {
        hasEntries = true
      }
    }
    if (tasks.length > 0) await Promise.all(tasks)
    return hasEntries
  }
  await pruneDir(overlayDir, '')

  await Promise.all(
    [...desired.values()].map(async ({ target, buf, sha256 }) => {
      const existing = await readFile(target).catch(() => null)
      if (existing && sha256Hex(existing) === sha256) return
      await mkdir(path.dirname(target), { recursive: true })
      await writeFile(target, buf)
    })
  )

  const overlayBuffers = new Map<string, Buffer>()
  for (const [rel, item] of desired) overlayBuffers.set(rel, item.buf)
  return { overlayFiles: [...desired.keys()].sort(), overlayBuffers }
}

async function removeEntry(target: string): Promise<void> {
  const st = await lstat(target).catch(() => null)
  if (!st) return
  if (st.isDirectory() && !st.isSymbolicLink()) {
    await rm(target, { recursive: true, force: true }).catch(() => {})
  } else {
    await rm(target, { force: true }).catch(() => {})
  }
}

const MAX_WORK_COPY_FILES = 10_000
const MAX_WORK_COPY_BYTES = 512 * 1024 * 1024
const COPY_SKIP_DIRS = new Set(['.git', 'node_modules', '.lumen-review', '__pycache__'])

function isPathInside(parent: string, child: string): boolean {
  const rel = path.relative(parent, child)
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
}

async function classifyCanonicalSource(
  absPath: string,
  rootReal: string,
  skipRealPaths: ReadonlyArray<string>
): Promise<{ kind: 'ok'; real: string } | { kind: 'skip' } | { kind: 'external' }> {
  const targetReal = await realpath(absPath).catch(() => null)
  if (!targetReal || !isPathInside(rootReal, targetReal)) {
    return { kind: 'external' }
  }
  for (const skipRoot of skipRealPaths) {
    if (isPathInside(skipRoot, targetReal)) {
      return { kind: 'skip' }
    }
  }
  const relFromRoot = path.relative(rootReal, targetReal)
  if (relFromRoot) {
    for (const seg of relFromRoot.split(path.sep)) {
      if (COPY_SKIP_DIRS.has(seg)) return { kind: 'skip' }
    }
  }
  return { kind: 'ok', real: targetReal }
}

async function copyFileIfChanged(src: string, dst: string): Promise<void> {
  const [srcSt, dstSt] = await Promise.all([stat(src), lstat(dst).catch(() => null)])
  if (dstSt && (dstSt.isSymbolicLink() || dstSt.isDirectory())) {
    await removeEntry(dst)
  } else if (dstSt && dstSt.isFile() && dstSt.size === srcSt.size && dstSt.mtimeMs >= srcSt.mtimeMs) {
    const [a, b] = await Promise.all([readFile(src), readFile(dst)])
    if (Buffer.compare(a, b) === 0) return
  }
  await copyFile(src, dst)
}

async function copyEntryFallback(
  src: string,
  dst: string,
  rootReal: string,
  skipRealPaths: ReadonlyArray<string>,
  activeAncestors: ReadonlySet<string>,
  budget: { files: number; bytes: number; maxFiles: number; maxBytes: number }
): Promise<boolean> {
  const canon = await classifyCanonicalSource(src, rootReal, skipRealPaths)
  if (canon.kind === 'external') {
    throw new Error(`Cannot stage external or broken symlink without symlink support: ${path.basename(src)}`)
  }
  if (canon.kind === 'skip') {
    await removeEntry(dst)
    return false
  }
  const targetSt = await stat(canon.real)
  if (targetSt.isDirectory()) {
    if (activeAncestors.has(canon.real)) {
      await removeEntry(dst)
      return false
    }
    const nextAncestors = new Set(activeAncestors)
    nextAncestors.add(canon.real)
    await copyDirFallback(canon.real, dst, rootReal, skipRealPaths, nextAncestors, budget)
    return true
  }
  if (targetSt.isFile()) {
    budget.files += 1
    budget.bytes += targetSt.size
    if (budget.files > budget.maxFiles || budget.bytes > budget.maxBytes) {
      throw new Error('Copy-based overlay staging exceeded safety budget')
    }
    await copyFileIfChanged(canon.real, dst)
    return true
  }
  return false
}

async function copyDirFallback(
  srcDir: string,
  dstDir: string,
  rootReal: string,
  skipRealPaths: ReadonlyArray<string>,
  activeAncestors: ReadonlySet<string>,
  budget: { files: number; bytes: number; maxFiles: number; maxBytes: number }
): Promise<void> {
  const canonDir = await classifyCanonicalSource(srcDir, rootReal, skipRealPaths)
  if (canonDir.kind === 'external') {
    throw new Error(`Cannot stage external directory without symlink support: ${path.basename(srcDir)}`)
  }
  if (canonDir.kind === 'skip') {
    await removeEntry(dstDir)
    return
  }
  const dstSt = await lstat(dstDir).catch(() => null)
  if (dstSt && (dstSt.isSymbolicLink() || !dstSt.isDirectory())) {
    await removeEntry(dstDir)
  }
  await mkdir(dstDir, { recursive: true })
  const entries = await readdir(canonDir.real, { withFileTypes: true })
  const expected = new Set<string>()
  for (const entry of entries) {
    if (COPY_SKIP_DIRS.has(entry.name)) continue
    const src = path.join(canonDir.real, entry.name)
    const staged = await copyEntryFallback(
      src,
      path.join(dstDir, entry.name),
      rootReal,
      skipRealPaths,
      activeAncestors,
      budget
    )
    if (staged) expected.add(entry.name)
  }
  const existing = await readdir(dstDir).catch(() => [])
  for (const name of existing) {
    if (!expected.has(name)) {
      await removeEntry(path.join(dstDir, name))
    }
  }
}

async function buildWorkDir(
  workDir: string,
  rootDir: string,
  overlayDir: string,
  overlayFiles: string[],
  opts: {
    outDir?: string
    ensureRealDirs?: string[]
    overlayBuffers?: Map<string, Buffer>
    symlinkFn?: (target: string, dest: string) => Promise<void>
    maxCopyFiles?: number
    maxCopyBytes?: number
  } = {}
): Promise<void> {
  const symlinkFn = opts.symlinkFn ?? ((target: string, dest: string) => symlink(target, dest))
  const overlaidSet = new Set(overlayFiles)
  const ancestorDirs = new Set<string>([''])
  for (const rel of overlaidSet) {
    let cur = path.posix.dirname(rel)
    while (cur && cur !== '.') {
      ancestorDirs.add(cur)
      cur = path.posix.dirname(cur)
    }
  }
  for (const rawDir of opts.ensureRealDirs ?? []) {
    let cur = rawDir.split(path.sep).join('/').replace(/^\/+|\/+$/g, '')
    while (cur && cur !== '.') {
      ancestorDirs.add(cur)
      cur = path.posix.dirname(cur)
    }
  }
  await mkdir(workDir, { recursive: true })
  const workResolved = path.resolve(workDir)
  const overlayResolved = path.resolve(overlayDir)
  const outResolved = opts.outDir ? path.resolve(opts.outDir) : null
  const rootReal = await realpath(rootDir).catch(() => path.resolve(rootDir))
  const skipRealPaths = await Promise.all(
    [workResolved, overlayResolved, ...(outResolved ? [outResolved] : [])].map((p) => realpath(p).catch(() => p))
  )
  const budget = {
    files: 0,
    bytes: 0,
    maxFiles: opts.maxCopyFiles ?? MAX_WORK_COPY_FILES,
    maxBytes: opts.maxCopyBytes ?? MAX_WORK_COPY_BYTES
  }

  const writeOverlayTarget = async (ovRel: string, dst: string, dstEntry: Dirent | undefined) => {
    if (dstEntry && (dstEntry.isSymbolicLink() || dstEntry.isDirectory())) {
      await removeEntry(dst)
    }
    const ovBuf = opts.overlayBuffers?.get(ovRel) ?? (await readFile(path.join(overlayDir, ...ovRel.split('/'))))
    const dstBuf = dstEntry && !dstEntry.isSymbolicLink() && dstEntry.isFile() ? await readFile(dst).catch(() => null) : null
    if (!dstBuf || Buffer.compare(ovBuf, dstBuf) !== 0) {
      await writeFile(dst, ovBuf)
    }
  }

  const sortedDirs = [...ancestorDirs].sort((a, b) => a.length - b.length || a.localeCompare(b))
  for (const relDir of sortedDirs) {
    const srcDir = relDir ? path.join(rootDir, ...relDir.split('/')) : rootDir
    const dstDir = relDir ? path.join(workDir, ...relDir.split('/')) : workDir
    let srcDirReal = rootReal
    if (relDir) {
      const srcDirLst = await lstat(srcDir).catch(() => null)
      if (srcDirLst) {
        const canonAnc = await classifyCanonicalSource(srcDir, rootReal, skipRealPaths)
        if (canonAnc.kind === 'external') {
          throw new Error(`Cannot stage overlay inside external or broken symlink directory: ${relDir}`)
        }
        if (canonAnc.kind === 'skip') {
          throw new Error(`Cannot stage overlay inside excluded or build output directory: ${relDir}`)
        }
        srcDirReal = canonAnc.real
      }
    }
    const dstSt = await lstat(dstDir).catch(() => null)
    if (dstSt && (dstSt.isSymbolicLink() || !dstSt.isDirectory())) {
      await removeEntry(dstDir)
    }
    await mkdir(dstDir, { recursive: true })

    const [srcEntries, existingDirents] = await Promise.all([
      readdir(srcDir, { withFileTypes: true }).catch(() => [] as Dirent[]),
      readdir(dstDir, { withFileTypes: true }).catch(() => [] as Dirent[])
    ])
    const dstEntryMap = new Map<string, Dirent>()
    for (const d of existingDirents) dstEntryMap.set(d.name, d)

    const expectedNames = new Set<string>()
    const activeAncestors = new Set<string>([rootReal, srcDirReal])
    const symlinkOrOverlayTasks: Array<Promise<void>> = []
    const fallbackEntries: Array<{ name: string; src: string; dst: string }> = []

    for (const entry of srcEntries) {
      const name = entry.name
      const entryRel = relDir ? `${relDir}/${name}` : name
      const src = path.join(srcDir, name)
      const srcResolved = path.resolve(src)
      if (srcResolved === workResolved || srcResolved === overlayResolved) continue
      expectedNames.add(name)
      const dst = path.join(dstDir, name)
      const dstEntry = dstEntryMap.get(name)

      if (ancestorDirs.has(entryRel)) {
        symlinkOrOverlayTasks.push(
          (async () => {
            if (dstEntry && (dstEntry.isSymbolicLink() || !dstEntry.isDirectory())) {
              await removeEntry(dst)
            }
            await mkdir(dst, { recursive: true })
          })()
        )
      } else if (overlaidSet.has(entryRel)) {
        symlinkOrOverlayTasks.push(writeOverlayTarget(entryRel, dst, dstEntry))
      } else {
        symlinkOrOverlayTasks.push(
          (async () => {
            if (dstEntry?.isSymbolicLink()) {
              const existingLink = await readlink(dst).catch(() => null)
              if (existingLink === src) return
            }
            if (dstEntry) await removeEntry(dst)
            try {
              await symlinkFn(src, dst)
            } catch {
              fallbackEntries.push({ name, src, dst })
            }
          })()
        )
      }
    }

    await Promise.all(symlinkOrOverlayTasks)

    for (const fb of fallbackEntries) {
      const staged = await copyEntryFallback(fb.src, fb.dst, rootReal, skipRealPaths, activeAncestors, budget)
      if (!staged) {
        expectedNames.delete(fb.name)
        await removeEntry(fb.dst)
      }
    }

    // Materialize overlaid files in relDir that do not yet exist on disk
    const extraOverlayTasks: Array<Promise<void>> = []
    for (const ovRel of overlaidSet) {
      const parent = path.posix.dirname(ovRel)
      const normParent = parent === '.' ? '' : parent
      if (normParent !== relDir) continue
      const name = path.posix.basename(ovRel)
      if (expectedNames.has(name)) continue
      expectedNames.add(name)
      const dst = path.join(dstDir, name)
      extraOverlayTasks.push(writeOverlayTarget(ovRel, dst, dstEntryMap.get(name)))
    }
    if (extraOverlayTasks.length > 0) await Promise.all(extraOverlayTasks)

    // Prune stale entries in dstDir
    const pruneTasks: Array<Promise<void>> = []
    for (const existing of dstEntryMap.keys()) {
      if (!expectedNames.has(existing)) {
        pruneTasks.push(removeEntry(path.join(dstDir, existing)))
      }
    }
    if (pruneTasks.length > 0) await Promise.all(pruneTasks)
  }
}

export interface LocalTransportDeps {
  extraTexBinDir?: string
  preambleCache?: PreambleCache
  toolInfo?: DetectedTools | null
  remoteFallback?: boolean
  symlinkFn?: (target: string, dest: string) => Promise<void>
  maxWorkCopyFiles?: number
  maxWorkCopyBytes?: number
}

export class LocalTransport implements CompileTransport {
  readonly kind = 'local' as const
  extraTexBinDir: string
  preambleCache: PreambleCache
  toolInfo: DetectedTools | null
  remoteFallback: boolean
  private symlinkFn?: (target: string, dest: string) => Promise<void>
  private maxWorkCopyFiles?: number
  private maxWorkCopyBytes?: number

  constructor(deps: LocalTransportDeps = {}) {
    this.extraTexBinDir = deps.extraTexBinDir ?? ''
    this.preambleCache = deps.preambleCache ?? createPreambleCache()
    this.toolInfo = deps.toolInfo ?? null
    this.remoteFallback = Boolean(deps.remoteFallback)
    this.symlinkFn = deps.symlinkFn
    this.maxWorkCopyFiles = deps.maxWorkCopyFiles
    this.maxWorkCopyBytes = deps.maxWorkCopyBytes
  }

  async detectTools(extraDir = this.extraTexBinDir) {
    this.extraTexBinDir = extraDir ?? ''
    this.toolInfo = await localDetectTools(this.extraTexBinDir)
    return {
      tools: this.toolInfo.tools,
      dirs: this.toolInfo.dirs,
      tex: this.toolInfo.tex as unknown as Record<string, unknown>
    }
  }

  private async ensureTools(): Promise<DetectedTools> {
    if (!this.toolInfo) await this.detectTools(this.extraTexBinDir)
    return this.toolInfo!
  }

  async locateTex(workspace: WorkspaceEntry, query: { sha256: string; bytes: number; text?: string }) {
    const { sha256, bytes, text } = query
    const { docs } = await scanTex(workspace.path, true)
    const exact: Array<{ file: string }> = []
    const scored: Array<{ file: string; score: number }> = []
    const textLf = typeof text === 'string' ? text.replace(/\r\n/g, '\n') : null
    const shaLfTarget = textLf !== null ? sha256Hex(textLf) : null

    for (const doc of docs) {
      const file = doc.path
      let info
      try {
        info = await stat(file)
      } catch {
        continue
      }
      if (info.size > MAX_TEX_BYTES) continue
      let raw: Buffer
      try {
        raw = await readFile(file)
      } catch {
        continue
      }
      const fileSha = sha256Hex(raw)
      const content = raw.toString('utf8')
      const contentLf = content.replace(/\r\n/g, '\n')
      const fileShaLf = sha256Hex(contentLf)
      if ((bytes !== undefined && info.size === bytes && fileSha === sha256) || (shaLfTarget && fileShaLf === shaLfTarget)) {
        exact.push({ file })
      } else if (exact.length === 0 && textLf !== null) {
        const score = similarity(textLf, contentLf)
        if (score > 0.05) scored.push({ file, score })
      }
    }
    scored.sort((a, b) => b.score - a.score)
    return { exact, scored }
  }

  async listTexFiles(workspace: WorkspaceEntry) {
    const { docs, dirs } = await scanTex(workspace.path, true)
    return { files: docs.map((doc) => doc.path), dirs }
  }

  async statAndReadTex(_workspace: WorkspaceEntry, file: string, maxBytes = MAX_TEX_BYTES) {
    try {
      const info = await stat(file)
      if (info.size > maxBytes) return null
      const raw = await readFile(file)
      return {
        size: info.size,
        sha256: sha256Hex(raw),
        text: raw.toString('utf8')
      }
    } catch {
      return null
    }
  }

  async statInputs(workspace: WorkspaceEntry, relPaths: string[] = []) {
    const result: Record<string, { size: number; mtimeMs: number } | null> = {}
    const base = path.resolve(workspace.path)
    for (const rel of relPaths) {
      if (typeof rel !== 'string' || !rel || rel.includes('\0')) continue
      const name = path.basename(rel)
      if (EXCLUDED_FILES.has(name) || isReviewSidecarName(name) || isReviewSidecarPath(rel)) {
        result[rel] = null
        continue
      }
      const target = path.resolve(base, rel)
      if (target !== base && !target.startsWith(base + path.sep)) {
        result[rel] = null
        continue
      }
      try {
        const info = await stat(target)
        result[rel] = { size: info.size, mtimeMs: info.mtimeMs }
      } catch {
        result[rel] = null
      }
    }
    return result
  }

  async statInputsWithReview(
    workspace: WorkspaceEntry,
    relPaths: string[] = [],
    opts: { reviewDigest?: boolean; agentSuggestions?: boolean } = {}
  ) {
    const stats = await this.statInputs(workspace, relPaths)
    const out: {
      stats: Record<string, { size: number; mtimeMs: number } | null>
      reviewDigest?: string | null
      agentSuggestions?: Array<{ name: string; rel: string; size: number; mtimeMs: number }>
    } = { stats }
    if (opts.reviewDigest) {
      out.reviewDigest = await computeLocalReviewDigest(workspace.path)
    }
    if (opts.agentSuggestions) {
      out.agentSuggestions = await listLocalAgentSuggestions(workspace.path)
    }
    return out
  }

  async resolveRoot(file: string, workspacePath?: string) {
    return localResolveRoot(file, workspacePath)
  }

  async chooseEngine(root: string, setting: string) {
    return localChooseEngine(root, setting)
  }

  async compileDocument({
    ctx,
    engine,
    useLatexmk = true,
    fastPass = false,
    draftMode = false,
    shellEscape = false,
    trustProjectLatexmkrc = false,
    precompilePreamble = true,
    forceRebuild = false,
    knownPdfSha256,
    overlays = new Map<string, string>(),
    virtualOverlays,
    outSetting = '',
    signal
  }: CompileDocumentParams & { virtualOverlays?: Map<string, string> }): Promise<CompileDocumentResult> {
    const toolInfo = await this.ensureTools()
    const outDir = ctx.outDir || (outSetting ? path.resolve(ctx.rootDir, outSetting) : path.join(ctx.rootDir, 'out'))
    const overlayDir = ctx.overlayDir
    const mergedOverlays = mergeOverlays(overlays, virtualOverlays)
    if (draftMode) {
      const currentMain = mergedOverlays.get(ctx.root) ?? (await readFile(ctx.root, 'utf8').catch(() => null))
      if (typeof currentMain === 'string') {
        const drafted = injectDraftGraphicx(currentMain)
        if (drafted !== currentMain) mergedOverlays.set(ctx.root, drafted)
      }
    }

    await mkdir(outDir, { recursive: true })
    const projReal = ctx.projectDir ? await realpath(ctx.projectDir).catch(() => path.resolve(ctx.projectDir)) : null
    const rootReal = await realpath(ctx.rootDir).catch(() => path.resolve(ctx.rootDir))
    const useProjHierarchy = Boolean(projReal && projReal !== rootReal && isPathInside(projReal, rootReal))
    const relRootFromProj = useProjHierarchy ? path.relative(projReal!, rootReal) : ''
    const stageBaseDir = useProjHierarchy ? projReal! : ctx.rootDir

    const [{ overlayFiles, overlayBuffers }, { dirs }] = await Promise.all([
      syncOverlayDir(overlayDir, stageBaseDir, mergedOverlays),
      scanTex(ctx.rootDir, true)
    ])
    const workDirPath = `${path.resolve(overlayDir)}-work`
    let activeWorkDir: string | undefined
    let activeOverlayDir = overlayDir

    const outSubdirs = dirs
      .map((dir) => path.relative(ctx.rootDir, dir))
      .filter((rel) => rel && !rel.startsWith('..'))
      .map((rel) => path.join(outDir, rel))

    const ensureSubdirsPromise =
      outSubdirs.length > 0 ? Promise.all(outSubdirs.map((d) => mkdir(d, { recursive: true }))) : Promise.resolve([])

    if (overlayFiles.length > 0) {
      try {
        await Promise.all([
          buildWorkDir(workDirPath, stageBaseDir, overlayDir, overlayFiles, {
            outDir,
            ensureRealDirs: relRootFromProj ? [relRootFromProj] : undefined,
            overlayBuffers,
            symlinkFn: this.symlinkFn,
            maxCopyFiles: this.maxWorkCopyFiles,
            maxCopyBytes: this.maxWorkCopyBytes
          }),
          ensureSubdirsPromise
        ])
        activeWorkDir = relRootFromProj ? path.join(workDirPath, relRootFromProj) : workDirPath
        activeOverlayDir = relRootFromProj ? path.join(overlayDir, relRootFromProj) : overlayDir
      } catch (err) {
        await ensureSubdirsPromise.catch(() => {})
        await rm(workDirPath, { recursive: true, force: true }).catch(() => {})
        const msg = err instanceof Error ? err.message : String(err)
        return {
          ok: false,
          produced: false,
          pdfUnchanged: false,
          pdfBytes: null,
          pdfSha256: null,
          pdfSize: 0,
          pdfMtime: 0,
          synctexGzBytes: null,
          inputsDigest: null,
          logText: '',
          issues: [
            {
              severity: 'error',
              file: null,
              line: null,
              message: `Failed to stage unsaved edits for compilation (save modified files to compile directly): ${msg}`
            }
          ],
          requirements: [],
          steps: [],
          engine,
          usedLatexmk: Boolean(useLatexmk && toolInfo.tools.latexmk),
          usedPreamble: false,
          durationMs: 0,
          logTail: ''
        }
      }
    } else {
      await Promise.all([
        lstat(workDirPath)
          .then(() => rm(workDirPath, { recursive: true, force: true }).catch(() => {}))
          .catch(() => {}),
        ensureSubdirsPromise
      ])
    }

    const res = await localCompileDocument({
      root: ctx.root,
      engine,
      tools: toolInfo.tools,
      tex: toolInfo.tex,
      searchDirs: toolInfo.dirs,
      useLatexmk,
      fastPass,
      draftMode,
      outDir,
      projectDir: ctx.projectDir,
      overlayDir: activeOverlayDir,
      overlayBaseDir: overlayDir,
      workDir: activeWorkDir,
      workBaseDir: activeWorkDir ? workDirPath : undefined,
      overlayFiles,
      shellEscape,
      trustProjectLatexmkrc,
      forceRebuild,
      knownPdfSha256,
      preambleCache: precompilePreamble ? this.preambleCache : null,
      signal
    })

    const base = path.basename(ctx.root).replace(/\.[^.]+$/, '')
    const synctexPath = path.join(outDir, `${base}.synctex.gz`)
    const pdfBytes = res.pdfBytes !== undefined ? res.pdfBytes : res.pdfPath ? await readFile(res.pdfPath).catch(() => null) : null
    const pdfSha256 = res.pdfSha256 ?? (pdfBytes ? sha256Hex(pdfBytes) : null)
    const synctexGzBytes = await readFile(synctexPath).catch(() => null)
    const digest = res.pdfPath
      ? await inputsDigest({
          flsPath: res.pdfPath.replace(/\.pdf$/, '.fls'),
          projectDir: ctx.projectDir ?? ctx.rootDir,
          rootDir: ctx.rootDir,
          overlayDir: activeOverlayDir,
          overlayBaseDir: overlayDir,
          workDir: activeWorkDir,
          workBaseDir: activeWorkDir ? workDirPath : undefined,
          outDir,
          extra: engine
        }).catch(() => null)
      : null

    return {
      ok: res.ok,
      produced: res.produced,
      pdfUnchanged: res.pdfUnchanged,
      pdfBytes,
      pdfSha256,
      pdfSize: res.pdfSize,
      pdfMtime: res.pdfMtime,
      synctexGzBytes,
      inputsDigest: digest,
      logText: res.logText,
      issues: res.issues,
      requirements: res.requirements ?? [],
      steps: res.steps ?? [],
      engine: res.engine,
      usedLatexmk: res.usedLatexmk,
      usedPreamble: res.usedPreamble,
      durationMs: res.durationMs,
      logTail: res.logTail
    }
  }

  async scanProject(build: {
    root: string
    rootDir: string
    outDir: string
    overlays: Map<string, string>
    virtualOverlays?: Map<string, string>
  }): Promise<ProjectData> {
    return localScanProject({
      ...build,
      overlays: mergeOverlays(build.overlays, build.virtualOverlays)
    })
  }

  private synctexFor(build: BuildSynctexState & { projectDir?: string }) {
    if (build.synctex) return build.synctex
    const base = path.basename(build.root).replace(/\.[^.]+$/, '')
    const projectDir = build.projectDir
    const relRoot =
      projectDir && projectDir !== build.rootDir && isPathInside(path.resolve(projectDir), path.resolve(build.rootDir))
        ? path.relative(path.resolve(projectDir), path.resolve(build.rootDir))
        : ''
    const workBaseDir = build.overlayDir ? `${path.resolve(build.overlayDir)}-work` : undefined
    const workDir = workBaseDir ? (relRoot ? path.join(workBaseDir, relRoot) : workBaseDir) : undefined
    const overlayDir = build.overlayDir ? (relRoot ? path.join(build.overlayDir, relRoot) : build.overlayDir) : undefined
    build.synctex = createSynctex({
      synctexPath: path.join(build.outDir, `${base}.synctex.gz`),
      rootDir: build.rootDir,
      projectDir,
      overlayDir,
      overlayBaseDir: build.overlayDir,
      workDir,
      workBaseDir
    })
    return build.synctex
  }

  async synctexForward(build: BuildSynctexState, file: string, line: number): Promise<ForwardHit | null> {
    return this.synctexFor(build).forward(file, line)
  }

  async synctexForwardBatch(
    build: BuildSynctexState,
    targets: ReadonlyArray<{ file?: string; line: number }>,
    defaultFile?: string
  ): Promise<Array<ForwardHit | null>> {
    const st = this.synctexFor(build) as {
      forwardBatch?: (
        targets: ReadonlyArray<{ file?: string; line: number }>,
        defaultFile?: string
      ) => Promise<Array<ForwardHit | null>>
    }
    if (st.forwardBatch) return st.forwardBatch(targets, defaultFile)
    return Promise.all(targets.map((t) => this.synctexFor(build).forward(t.file ?? defaultFile ?? build.root, t.line)))
  }

  async synctexInverse(build: BuildSynctexState, page: number, x: number, y: number): Promise<InverseHit | null> {
    return this.synctexFor(build).inverse(page, x, y)
  }

  dispose() {}
}
