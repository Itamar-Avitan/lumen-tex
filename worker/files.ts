// SPDX-License-Identifier: MIT
// Portions derived from wooseungw/rich-tex-editor (MIT, © 2026 Seungwoo Woo); modified for Lumen TeX.
// Workspace-bounded file, project-tree, and image I/O for both Local and SSH workspaces.
import type { OrcaWorkerApi } from 'orca/worker'
import { createHash, randomUUID } from 'node:crypto'
import * as fs from 'node:fs/promises'
import * as path from 'node:path'
import { CONFLICT_OUTSIDE, mergeText } from '../src/merge'
import {
  IMAGE_EXTENSIONS,
  MAX_IMAGE_BYTES,
  MAX_TEXT_FILE_BYTES,
  READ_CHUNK_BYTES,
  UPLOAD_CHUNK_BYTES,
  type FileCategory,
  type ImageExtension,
  type ProjectFileEntry,
  type TexLocation
} from '../src/protocol'
import { isReviewSidecarPath } from './review/store'
import { isInside, isInsidePosix, isSensitiveRelPath, normalizeHostKey, projectIdentityKey, relativeSegments, toPosixRel } from './tex/paths'
import { PdfDrawings } from './tex/picture/pdf'
import { preambleGraphicsPaths, preambleOf, readSmall, RootFinder } from './tex/picture/root'
import { documentClass } from './tex/picture/engine'
import type { ToolchainCache } from './tex/picture/tools'
import type { CompileTransport, WorkspaceEntry } from './transport/index'

const TEX_EXTENSIONS = new Set(['.tex', '.ltx', '.latex'])
const BIB_EXTENSIONS = new Set(['.bib'])
const STYLE_EXTENSIONS = new Set(['.sty', '.cls', '.bst', '.clo', '.def', '.dtx'])
const SKIPPED_FOLDERS = new Set([
  'node_modules',
  'build',
  'dist',
  'out',
  'target',
  '__pycache__',
  'venv',
  '.git',
  '.orca',
  '.lumen-review',
  '.lumen'
])
const MAX_DEPTH = 8
const MAX_ENTRIES = 5000
const MAX_NAME_ATTEMPTS = 1000
const UPLOAD_IDLE_MS = 2 * 60 * 1000
const MAX_UPLOADS = 8
const MAX_GRAPHICS_PATHS = 32
const FOUND_TTL_MS = 10000

const MIME: Record<ImageExtension, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  svg: 'image/svg+xml',
  pdf: 'application/pdf'
}

export interface ResolvedTarget {
  projectDir: string
  rootDir: string
  workspace: WorkspaceEntry | null
  transport: CompileTransport
  hostKey?: string
  workspaceId?: string | null
}

export interface FilesDeps {
  resolveTarget(input: {
    sessionId?: string
    workspaceId?: string
    projectDir?: string
    hostId?: string | null
    hostKey?: string
    location?: TexLocation | null
  }): Promise<ResolvedTarget | null>
  locateTex?(query: { sha256: string; bytes: number; text?: string }): Promise<{
    location: TexLocation | null
    workspace: string | null
    isRemote?: boolean
    hostId?: string | null
  }>
  takeText?(input: { text?: string; textId?: string }): string | undefined
  roots?: RootFinder
  toolchains: ToolchainCache
}

export function fail(code: string, message: string): never {
  throw Object.assign(new Error(`${code}: ${message}`), { code })
}

const errorCode = (error: unknown) => (error as { code?: unknown } | null)?.code

export function imageExtension(name: string): ImageExtension | null {
  const ext = path.extname(name).slice(1).toLowerCase()
  return IMAGE_EXTENSIONS.find((known) => known === ext) ?? null
}

export function splitName(name: unknown): { stem: string; ext: ImageExtension } | null {
  if (typeof name !== 'string') return null
  const trimmed = name.trim()
  const ext = imageExtension(trimmed)
  if (!ext) return null
  const stem = trimmed
    .slice(0, -(ext.length + 1))
    .replace(/[^A-Za-z0-9._-]/g, '-')
    .replace(/-+/g, '-')
    .slice(0, 100)
    .replace(/^[-.]+|[-.]+$/g, '')
  return { stem: stem || 'image', ext }
}

export function categorizeFile(rel: string): { category: FileCategory; editable: boolean } {
  const ext = path.extname(rel).toLowerCase()
  if (TEX_EXTENSIONS.has(ext)) return { category: 'tex', editable: true }
  if (BIB_EXTENSIONS.has(ext)) return { category: 'bib', editable: true }
  if (STYLE_EXTENSIONS.has(ext)) return { category: 'style', editable: true }
  if (imageExtension(rel)) return { category: 'image', editable: false }
  return { category: 'other', editable: false }
}

async function hashFile(file: string): Promise<string | null> {
  try {
    return createHash('sha256').update(await fs.readFile(file)).digest('hex')
  } catch {
    return null
  }
}

export async function stillMatches(location: TexLocation, sha256: string): Promise<boolean> {
  return (await hashFile(path.join(location.root, location.dir, location.file))) === sha256
}

export async function findTex(root: string, sha256: string, bytes: number): Promise<TexLocation | null> {
  let best: { location: TexLocation; mtimeMs: number } | null = null
  let seen = 0
  let level = ['']
  for (let depth = 0; depth <= MAX_DEPTH && level.length > 0 && seen < MAX_ENTRIES; depth++) {
    const listings = await Promise.all(
      level.map((dir) =>
        fs.readdir(path.join(root, dir), { withFileTypes: true }).then(
          (entries) => ({ dir, entries }),
          () => ({ dir, entries: [] as import('node:fs').Dirent[] })
        )
      )
    )
    const next: string[] = []
    for (const { dir, entries } of listings) {
      for (const entry of entries) {
        if (++seen > MAX_ENTRIES) break
        const rel = dir ? `${dir}/${entry.name}` : entry.name
        if (entry.isDirectory()) {
          if (!entry.name.startsWith('.') && !SKIPPED_FOLDERS.has(entry.name)) next.push(rel)
          continue
        }
        if (!entry.isFile() || !TEX_EXTENSIONS.has(path.extname(entry.name).toLowerCase())) continue
        const file = path.join(root, rel)
        const stat = await fs.stat(file).catch(() => null)
        if (!stat || stat.size !== bytes || (best && stat.mtimeMs <= best.mtimeMs)) continue
        if ((await hashFile(file)) === sha256) {
          best = { location: { root, dir, file: entry.name }, mtimeMs: stat.mtimeMs }
        }
      }
    }
    level = next
  }
  return best?.location ?? null
}

export async function makeFolder(realRoot: string, folder: string): Promise<string> {
  let existing = folder
  let real: string
  for (;;) {
    try {
      real = await fs.realpath(existing)
      break
    } catch (error) {
      const parent = path.dirname(existing)
      if (errorCode(error) !== 'ENOENT' || parent === existing) throw error
      existing = parent
    }
  }
  if (!isInside(realRoot, real)) fail('outside_workspace', 'the folder is outside the workspace')
  await fs.mkdir(folder, { recursive: true })
  real = await fs.realpath(folder)
  if (!isInside(realRoot, real)) fail('outside_workspace', 'the folder is outside the workspace')
  return real
}

const nameAt = (stem: string, ext: string, n: number) => (n === 0 ? `${stem}.${ext}` : `${stem}-${n}.${ext}`)

export async function freeName(folder: string, stem: string, ext: string): Promise<string> {
  for (let n = 0; n < MAX_NAME_ATTEMPTS; n++) {
    const name = nameAt(stem, ext, n)
    try {
      await fs.lstat(path.join(folder, name))
    } catch (error) {
      if (errorCode(error) === 'ENOENT') return name
      throw error
    }
  }
  fail('conflict', `no free name for ${stem}.${ext}`)
}

export async function writeUnique(folder: string, stem: string, ext: string, data: Buffer): Promise<string> {
  for (let n = 0; n < MAX_NAME_ATTEMPTS; n++) {
    const name = nameAt(stem, ext, n)
    const target = path.join(folder, name)
    let handle: fs.FileHandle
    try {
      handle = await fs.open(target, 'wx')
    } catch (error) {
      if (errorCode(error) === 'EEXIST') continue
      throw error
    }
    try {
      await handle.writeFile(data)
      await handle.close()
    } catch (error) {
      await handle.close().catch(() => undefined)
      await fs.rm(target, { force: true })
      throw error
    }
    return name
  }
  fail('conflict', `no free name for ${stem}.${ext}`)
}

export interface FoundImage {
  file: string
  path: string
  mime: string
}

export async function findImage(
  realRoot: string,
  texDir: string,
  ref: string,
  graphicsPath: string[]
): Promise<FoundImage | null> {
  const folders = [texDir, ...graphicsPath.map((folder) => path.resolve(texDir, folder))]
  const names = imageExtension(ref)
    ? [ref]
    : [...IMAGE_EXTENSIONS.map((ext) => `${ref}.${ext}`), ...IMAGE_EXTENSIONS.map((ext) => `${ref}.${ext.toUpperCase()}`)]
  for (const folder of folders) {
    for (const name of names) {
      const candidate = path.resolve(folder, name)
      const file = await fs.realpath(candidate).catch(() => null)
      const ext = file && imageExtension(file)
      if (!file || !ext || !isInside(realRoot, file)) continue
      const stat = await fs.stat(file).catch(() => null)
      if (!stat?.isFile() || stat.size > MAX_IMAGE_BYTES) continue
      return { file, path: path.relative(texDir, candidate).split(path.sep).join('/'), mime: MIME[ext] }
    }
  }
  return null
}

/** Validates and resolves a project-relative text file inside `projectDir` (local). */
export async function resolveContainedLocalFile(
  projectDir: string,
  rel: string,
  { allowMissing = false }: { allowMissing?: boolean } = {}
): Promise<{ realRoot: string; target: string; relPosix: string }> {
  const segments = relativeSegments(rel)
  if (!segments || segments.length === 0) fail('invalid_params', 'rel must be a relative path without ..')
  const relPosix = segments.join('/')
  if (isSensitiveRelPath(relPosix) || (isReviewSidecarPath(relPosix) && relPosix !== '.lumen-review.json')) {
    fail('not_permitted', 'refusing access to sensitive or .git path')
  }
  const realRoot = await fs.realpath(projectDir).catch(() => fail('invalid_location', 'workspace root does not exist'))
  const candidate = path.resolve(realRoot, ...segments)
  if (!isInside(realRoot, candidate)) fail('not_permitted', 'path escapes workspace root')
  if (allowMissing) {
    const parentReal = await makeFolder(realRoot, path.dirname(candidate))
    const target = path.join(parentReal, path.basename(candidate))
    // If target already exists as a symlink, verify its resolved target stays inside realRoot and is not sensitive.
    const existingReal = await fs.realpath(target).catch(() => null)
    if (existingReal && !isInside(realRoot, existingReal)) fail('not_permitted', 'symlink target escapes workspace')
    const finalTarget = existingReal ?? target
    const realRel = toPosixRel(realRoot, finalTarget)
    if (isSensitiveRelPath(realRel) || (isReviewSidecarPath(realRel) && realRel !== '.lumen-review.json')) {
      fail('not_permitted', 'refusing access to sensitive or .git path')
    }
    return { realRoot, target: finalTarget, relPosix }
  }
  const realTarget = await fs.realpath(candidate).catch(() => fail('action_failed', `file not found: ${relPosix}`))
  if (!isInside(realRoot, realTarget)) fail('not_permitted', 'symlink target escapes workspace')
  const realRel = toPosixRel(realRoot, realTarget)
  if (isSensitiveRelPath(realRel) || (isReviewSidecarPath(realRel) && realRel !== '.lumen-review.json')) {
    fail('not_permitted', 'refusing access to sensitive or .git path')
  }
  return { realRoot, target: realTarget, relPosix }
}

export async function listProjectFilesLocal(projectDir: string): Promise<ProjectFileEntry[]> {
  const realRoot = await fs.realpath(projectDir).catch(() => null)
  if (!realRoot) return []
  const files: ProjectFileEntry[] = []
  const queue: Array<{ dir: string; relDir: string; depth: number }> = [{ dir: realRoot, relDir: '', depth: 0 }]
  let seen = 0
  while (queue.length > 0 && seen < MAX_ENTRIES && files.length < 1500) {
    const { dir, relDir, depth } = queue.shift()!
    const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => [])
    entries.sort((a, b) => a.name.localeCompare(b.name))
    for (const entry of entries) {
      if (++seen > MAX_ENTRIES) break
      if (entry.name.startsWith('.') || SKIPPED_FOLDERS.has(entry.name)) continue
      const full = path.join(dir, entry.name)
      const rel = relDir ? `${relDir}/${entry.name}` : entry.name
      if (isSensitiveRelPath(rel) || isReviewSidecarPath(rel)) continue
      if (entry.isDirectory()) {
        if (depth < MAX_DEPTH) queue.push({ dir: full, relDir: rel, depth: depth + 1 })
        continue
      }
      if (!entry.isFile()) continue
      const { category, editable } = categorizeFile(rel)
      const ext = path.extname(entry.name).toLowerCase()
      if (!editable && category === 'other' && !['.txt', '.md', '.csv', '.json', '.yaml', '.yml'].includes(ext)) continue
      const st = await fs.stat(full).catch(() => null)
      if (!st || !st.isFile()) continue
      files.push({ rel, name: entry.name, category, size: st.size, mtimeMs: st.mtimeMs, editable })
    }
  }
  const order: Record<FileCategory, number> = { tex: 0, bib: 1, style: 2, image: 3, other: 4 }
  return files.sort((a, b) => order[a.category] - order[b.category] || a.rel.localeCompare(b.rel))
}

function assertValidTextBuffer(buf: Buffer, label: string): string {
  if (buf.length > MAX_TEXT_FILE_BYTES) fail('too_large', `${label} exceeds 4 MiB limit`)
  if (buf.includes(0)) fail('invalid_params', `${label} appears to be a binary file`)
  return buf.toString('utf8')
}

export async function readProjectFileLocal(
  projectDir: string,
  rel: string
): Promise<{ rel: string; text: string; sha256: string; size: number; mtimeMs: number }> {
  const { target, relPosix } = await resolveContainedLocalFile(projectDir, rel)
  const st = await fs.stat(target).catch(() => fail('action_failed', `cannot stat ${relPosix}`))
  if (!st.isFile()) fail('invalid_params', `${relPosix} is not a regular file`)
  if (st.size > MAX_TEXT_FILE_BYTES) fail('too_large', `${relPosix} exceeds 4 MiB limit`)
  const buf = await fs.readFile(target)
  const text = assertValidTextBuffer(buf, relPosix)
  const sha256 = createHash('sha256').update(buf).digest('hex')
  return { rel: relPosix, text, sha256, size: st.size, mtimeMs: st.mtimeMs }
}

const isCount = (value: unknown, min = 0): value is number => Number.isSafeInteger(value) && (value as number) >= min
const fields = <T>(input: T): Partial<T> => {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) fail('invalid_params', 'expected an object')
  return input
}

export function registerFilesAndImages(orca: OrcaWorkerApi, deps: FilesDeps): void {
  const uploads = new Map<
    string,
    {
      id: string
      target: ResolvedTarget
      realRoot: string
      folder: string
      relFolder: string
      segments: string[]
      stem: string
      ext: string
      bytes: number
      chunks: Buffer[]
      received: number
      next: number
      touched: number
    }
  >()
  const foundImages = new Map<string, { at: number; image: FoundImage }>()
  const sectionFolders = new Map<string, { at: number; value: Promise<{ rootDir: string; folders: string[] } | null> }>()
  const lastReadText = new Map<string, { sha256: string; text: string }>()
  const roots = deps.roots ?? new RootFinder()
  const pdfs = new PdfDrawings(() => deps.toolchains.get())

  function targetIdentityKey(target: ResolvedTarget): string {
    const hKey = normalizeHostKey(
      target.hostKey ?? target.workspace?.hostId ?? (target.transport.kind === 'ssh' ? 'ssh' : 'local')
    )
    const wsId = target.workspaceId ?? target.workspace?.id ?? null
    return projectIdentityKey(hKey, wsId, target.projectDir)
  }

  function rememberRead(target: ResolvedTarget, rel: string, sha256: string, text: string): void {
    const key = `${targetIdentityKey(target)}\0${rel}`
    lastReadText.delete(key)
    lastReadText.set(key, { sha256, text })
    if (lastReadText.size > 128) lastReadText.delete(lastReadText.keys().next().value as string)
  }

  function forgetIdleUploads(): void {
    const now = Date.now()
    for (const [id, pending] of uploads) if (now - pending.touched > UPLOAD_IDLE_MS) uploads.delete(id)
  }

  function getUpload(uploadId: unknown) {
    forgetIdleUploads()
    const found = typeof uploadId === 'string' ? uploads.get(uploadId) : undefined
    if (!found) fail('invalid_params', 'unknown or expired upload')
    found.touched = Date.now()
    return found
  }

  // ------------------------------------------------------------------ project.listFiles / readFile / writeFile

  orca.panels.handle('project.listFiles', async (input) => {
    const raw = fields(input) as { sessionId?: string; workspaceId?: string; projectDir?: string; hostId?: string | null; hostKey?: string }
    const { sessionId, workspaceId, projectDir, hostId, hostKey } = raw
    const target = await deps.resolveTarget({ sessionId, workspaceId, projectDir, hostId, hostKey })
    if (!target) fail('invalid_location', 'no workspace or project is active')
    if (target.transport.kind === 'ssh' && target.transport.execHelper) {
      const res = await target.transport.execHelper<{ files: ProjectFileEntry[] }>('list_files', {
        workspaceRoot: target.projectDir
      })
      return { projectDir: target.projectDir, isRemote: true, files: res.files ?? [] }
    }
    const files = await listProjectFilesLocal(target.projectDir)
    return { projectDir: target.projectDir, isRemote: false, files }
  })

  orca.panels.handle('project.readFile', async (input) => {
    const raw = fields(input) as { sessionId?: string; rel?: unknown; workspaceId?: string; projectDir?: string; hostId?: string | null; hostKey?: string }
    const { sessionId, rel, workspaceId, projectDir, hostId, hostKey } = raw
    if (typeof rel !== 'string' || !rel) fail('invalid_params', 'rel is required')
    const segs = relativeSegments(rel)
    if (!segs || segs.length === 0 || isSensitiveRelPath(segs.join('/')) || (isReviewSidecarPath(segs.join('/')) && segs.join('/') !== '.lumen-review.json')) {
      fail('not_permitted', 'invalid or restricted path')
    }
    const relPosix = segs.join('/')
    const target = await deps.resolveTarget({ sessionId, workspaceId, projectDir, hostId, hostKey })
    if (!target) fail('invalid_location', 'no workspace or project is active')

    if (target.transport.kind === 'ssh' && target.transport.execHelper) {
      const res = await target.transport.execHelper<{
        ok: boolean
        error?: string
        rel: string
        text: string
        sha256: string
        size: number
        mtimeMs: number
      }>('read_file', { workspaceRoot: target.projectDir, rel: relPosix, maxBytes: MAX_TEXT_FILE_BYTES })
      if (!res.ok) fail(res.error === 'path_traversal_rejected' ? 'not_permitted' : 'action_failed', res.error ?? 'read failed')
      rememberRead(target, res.rel, res.sha256, res.text)
      return { rel: res.rel, text: res.text, sha256: res.sha256, size: res.size, mtimeMs: res.mtimeMs }
    }

    const res = await readProjectFileLocal(target.projectDir, relPosix)
    rememberRead(target, res.rel, res.sha256, res.text)
    return res
  })

  orca.panels.handle('project.writeFile', async (input) => {
    const raw = fields(input) as {
      sessionId?: string
      rel?: unknown
      baseSha256?: string | null
      workspaceId?: string
      projectDir?: string
      hostId?: string | null
      hostKey?: string
      text?: string
      textId?: string
    }
    const { sessionId, rel, baseSha256, workspaceId, projectDir, hostId, hostKey } = raw
    if (typeof rel !== 'string' || !rel) fail('invalid_params', 'rel is required')
    const segs = relativeSegments(rel)
    if (!segs || segs.length === 0 || isSensitiveRelPath(segs.join('/')) || (isReviewSidecarPath(segs.join('/')) && segs.join('/') !== '.lumen-review.json')) {
      fail('not_permitted', 'invalid or restricted path')
    }
    const relPosix = segs.join('/')
    const text = deps.takeText ? deps.takeText(raw as { text?: string; textId?: string }) : raw.text
    if (typeof text !== 'string') fail('invalid_params', 'text is required')
    const buf = Buffer.from(text, 'utf8')
    assertValidTextBuffer(buf, relPosix)

    const target = await deps.resolveTarget({ sessionId, workspaceId, projectDir, hostId, hostKey })
    if (!target) fail('invalid_location', 'no workspace or project is active')

    if (target.transport.kind === 'ssh' && target.transport.execHelper) {
      const current = await target.transport.execHelper<{
        ok: boolean
        error?: string
        text?: string
        sha256?: string
        size?: number
        mtimeMs?: number
      }>('read_file', { workspaceRoot: target.projectDir, rel: relPosix, maxBytes: MAX_TEXT_FILE_BYTES }).catch(() => null)
      let finalText = text
      let merged = false
      let conflict = false
      if (current?.ok && typeof baseSha256 === 'string' && current.sha256 && current.sha256 !== baseSha256) {
        const knownBase = lastReadText.get(`${targetIdentityKey(target)}\0${relPosix}`)
        if (knownBase && knownBase.sha256 === baseSha256) {
          finalText = mergeText(knownBase.text, current.text ?? '', text)
          merged = true
          conflict = finalText.includes(CONFLICT_OUTSIDE)
        } else {
          return {
            ok: false,
            rel: relPosix,
            sha256: current.sha256,
            size: current.size ?? 0,
            mtimeMs: current.mtimeMs ?? 0,
            text: current.text,
            conflict: true
          }
        }
      }
      const written = await target.transport.execHelper<{
        ok: boolean
        error?: string
        rel: string
        sha256: string
        size: number
        mtimeMs: number
      }>('write_file', { workspaceRoot: target.projectDir, rel: relPosix, text: finalText, atomic: true })
      if (!written.ok) fail(written.error === 'path_traversal_rejected' ? 'not_permitted' : 'action_failed', written.error ?? 'write failed')
      rememberRead(target, relPosix, written.sha256, finalText)
      return {
        ok: true,
        rel: relPosix,
        sha256: written.sha256,
        size: written.size,
        mtimeMs: written.mtimeMs,
        ...(merged ? { merged: true, text: finalText, conflict } : {})
      }
    }

    const { target: absFile } = await resolveContainedLocalFile(target.projectDir, relPosix, { allowMissing: true })
    const existingBuf = await fs.readFile(absFile).catch(() => null)
    let finalText = text
    let merged = false
    let conflict = false
    if (existingBuf && typeof baseSha256 === 'string') {
      const diskSha = createHash('sha256').update(existingBuf).digest('hex')
      if (diskSha !== baseSha256) {
        const diskText = assertValidTextBuffer(existingBuf, relPosix)
        const knownBase = lastReadText.get(`${targetIdentityKey(target)}\0${relPosix}`)
        if (knownBase && knownBase.sha256 === baseSha256) {
          finalText = mergeText(knownBase.text, diskText, text)
          merged = true
          conflict = finalText.includes(CONFLICT_OUTSIDE)
        } else {
          const st = await fs.stat(absFile)
          return {
            ok: false,
            rel: relPosix,
            sha256: diskSha,
            size: st.size,
            mtimeMs: st.mtimeMs,
            text: diskText,
            conflict: true
          }
        }
      }
    }
    const finalBuf = Buffer.from(finalText, 'utf8')
    assertValidTextBuffer(finalBuf, relPosix)
    const tmp = `${absFile}.${process.pid}.${Date.now()}.tmp`
    await fs.writeFile(tmp, finalBuf)
    await fs.rename(tmp, absFile)
    const st = await fs.stat(absFile)
    const sha256 = createHash('sha256').update(finalBuf).digest('hex')
    rememberRead(target, relPosix, sha256, finalText)
    return {
      ok: true,
      rel: relPosix,
      sha256,
      size: st.size,
      mtimeMs: st.mtimeMs,
      ...(merged ? { merged: true, text: finalText, conflict } : {})
    }
  })

  // ------------------------------------------------------------------ tex.locate

  if (deps.locateTex) {
    const locateTex = deps.locateTex
    orca.panels.handle('tex.locate', async (input) => {
      const { sha256, bytes, text } = fields(input)
      if (typeof sha256 !== 'string' || !/^[0-9a-f]{64}$/i.test(sha256)) fail('invalid_params', 'sha256 must be 64 hex digits')
      if (!isCount(bytes)) fail('invalid_params', 'bytes must be a size')
      return locateTex({ sha256: sha256.toLowerCase(), bytes, text: typeof text === 'string' ? text : undefined })
    })
  }

  // ------------------------------------------------------------------ images (local & SSH)

  function resolveTexDir(target: ResolvedTarget, location: TexLocation | null | undefined): string {
    if (!location) return target.rootDir || target.projectDir
    const segs = relativeSegments(location.dir) ?? fail('invalid_location', 'dir must be a relative path without ..')
    const p = target.transport.kind === 'ssh' ? path.posix : path
    return p.join(target.projectDir, ...segs)
  }

  orca.panels.handle('image.begin', async (input) => {
    const { sessionId, location, folder, name, bytes } = fields(input)
    const parts = splitName(name) ?? fail('invalid_params', `name must end in .${IMAGE_EXTENSIONS.join(', .')}`)
    if (!isCount(bytes, 1)) fail('invalid_params', 'bytes must be a positive integer')
    if (bytes > MAX_IMAGE_BYTES) fail('too_large', `images are limited to ${MAX_IMAGE_BYTES} bytes`)
    const segments = relativeSegments(folder) ?? fail('invalid_params', 'folder must be a relative path without ..')
    forgetIdleUploads()
    if (uploads.size >= MAX_UPLOADS) fail('rate_limited', 'too many uploads in progress')

    const target = (await deps.resolveTarget({ sessionId, location })) ?? fail('invalid_location', 'no workspace is focused')
    const texDir = resolveTexDir(target, location)

    if (target.transport.kind === 'ssh' && target.transport.execHelper) {
      const relFromProj = path.posix.relative(target.projectDir, path.posix.join(texDir, ...segments))
      if (relFromProj.startsWith('..') || path.posix.isAbsolute(relFromProj)) {
        fail('outside_workspace', 'the folder is outside the workspace')
      }
      const uploadId = randomUUID()
      const fileName = `${parts.stem}.${parts.ext}`
      uploads.set(uploadId, {
        id: uploadId,
        target,
        realRoot: target.projectDir,
        folder: path.posix.join(texDir, ...segments),
        relFolder: relFromProj,
        segments,
        ...parts,
        bytes,
        chunks: [],
        received: 0,
        next: 0,
        touched: Date.now()
      })
      return { uploadId, path: [...segments, fileName].join('/') }
    }

    const realRoot = await fs.realpath(target.projectDir).catch(() => fail('invalid_location', 'the workspace is not on this machine'))
    const destFolder = path.join(texDir, ...segments)
    const realFolder = await makeFolder(realRoot, destFolder)
    const fileName = await freeName(realFolder, parts.stem, parts.ext)
    const uploadId = randomUUID()
    uploads.set(uploadId, {
      id: uploadId,
      target,
      realRoot,
      folder: destFolder,
      relFolder: '',
      segments,
      ...parts,
      bytes,
      chunks: [],
      received: 0,
      next: 0,
      touched: Date.now()
    })
    return { uploadId, path: [...segments, fileName].join('/') }
  })

  orca.panels.handle('image.chunk', async (input) => {
    const { uploadId, index, data } = fields(input)
    const current = getUpload(uploadId)
    try {
      if (index !== current.next) fail('invalid_params', `expected chunk ${current.next}`)
      const chunk = typeof data === 'string' ? Buffer.from(data, 'base64') : null
      if (!chunk || chunk.toString('base64') !== data) fail('invalid_params', 'data must be base64')
      if (chunk.length > UPLOAD_CHUNK_BYTES) fail('too_large', `chunks are limited to ${UPLOAD_CHUNK_BYTES} bytes`)
      if (current.received + chunk.length > current.bytes) fail('too_large', `more than the ${current.bytes} bytes declared`)
      current.chunks.push(chunk)
      current.received += chunk.length
      current.next++
      return { received: current.received }
    } catch (error) {
      uploads.delete(current.id)
      throw error
    }
  })

  orca.panels.handle('image.commit', async (input) => {
    const { uploadId } = fields(input)
    const current = getUpload(uploadId)
    uploads.delete(current.id)
    if (current.received !== current.bytes) {
      fail('invalid_params', `received ${current.received} of ${current.bytes} bytes`)
    }
    const bytes = Buffer.concat(current.chunks)
    if (current.target.transport.kind === 'ssh' && current.target.transport.execHelper) {
      const res = await current.target.transport.execHelper<{ ok: boolean; error?: string; fileName?: string }>('write_binary', {
        workspaceRoot: current.target.projectDir,
        relDir: current.relFolder,
        stem: current.stem,
        ext: current.ext,
        dataB64: bytes.toString('base64')
      })
      if (!res.ok || !res.fileName) fail('action_failed', res.error ?? 'remote image write failed')
      return { path: [...current.segments, res.fileName].join('/') }
    }
    const realFolder = await makeFolder(current.realRoot, current.folder)
    const fileName = await writeUnique(realFolder, current.stem, current.ext, bytes)
    return { path: [...current.segments, fileName].join('/') }
  })

  async function lookUpLocal(
    target: ResolvedTarget,
    location: TexLocation | null,
    ref: string,
    folders: string[]
  ): Promise<FoundImage | null> {
    const realRoot = await fs.realpath(target.projectDir).catch(() => null)
    if (!realRoot) return null
    const texDir = resolveTexDir(target, location)
    const targetId = targetIdentityKey(target)
    const key = JSON.stringify([targetId, realRoot, texDir, location?.file ?? null, ref, folders])
    const known = foundImages.get(key)
    if (
      known &&
      Date.now() - known.at < FOUND_TTL_MS &&
      (await fs.stat(known.image.file).then((s) => s.isFile(), () => false))
    ) {
      return known.image
    }
    foundImages.delete(key)

    let image = await findImage(realRoot, texDir, ref, folders)
    if (!image && location) {
      const rootKey = `${targetId}\0${realRoot}\0${texDir}\0${location.file}`
      let hit = sectionFolders.get(rootKey)
      if (!hit || Date.now() - hit.at >= FOUND_TTL_MS) {
        const value = (async () => {
          const realDir = await fs.realpath(texDir).catch(() => null)
          if (!realDir) return null
          const file = path.join(realDir, location.file)
          const text = (await readSmall(realRoot, file)) ?? ''
          const root = await roots.find(realRoot, file, text.slice(0, 4096))
          let rootDir = realDir
          let preamble = ''
          if (root) {
            rootDir = path.dirname(root.file)
            preamble = root.preamble
          } else if (documentClass(text)) preamble = preambleOf(text)
          if (!preamble) return null
          return { rootDir, folders: await preambleGraphicsPaths(realRoot, rootDir, preamble) }
        })().catch(() => null)
        hit = { at: Date.now(), value }
        sectionFolders.set(rootKey, hit)
        if (sectionFolders.size > 64) sectionFolders.delete(sectionFolders.keys().next().value as string)
      }
      const found = await hit.value
      if (found) {
        image = await findImage(realRoot, found.rootDir, ref, [...found.folders, ...folders].slice(0, MAX_GRAPHICS_PATHS))
      }
    }
    if (image) {
      foundImages.set(key, { at: Date.now(), image })
      if (foundImages.size > 512) foundImages.delete(foundImages.keys().next().value as string)
    }
    return image
  }

  orca.panels.handle('image.stat', async (input) => {
    const { sessionId, location, ref, graphicsPath = [] } = fields(input)
    if (typeof ref !== 'string' || ref === '' || ref.includes('\0')) fail('invalid_params', 'ref must be a path')
    if (!Array.isArray(graphicsPath)) fail('invalid_params', 'graphicsPath must be a list')
    const target = await deps.resolveTarget({ sessionId, location: location ?? null })
    if (!target) return { found: false as const }
    const folders = graphicsPath.filter((f): f is string => typeof f === 'string' && !f.includes('\0')).slice(0, MAX_GRAPHICS_PATHS)

    if (target.transport.kind === 'ssh' && target.transport.execHelper) {
      const texDir = resolveTexDir(target, location ?? null)
      const relTexDir = path.posix.relative(target.projectDir, texDir)
      const res = await target.transport.execHelper<
        { found: false } | { found: true; path: string; size: number; mtimeMs: number }
      >('stat_binary', {
        workspaceRoot: target.projectDir,
        texDirRel: relTexDir === '' || !relTexDir.startsWith('..') ? relTexDir : '',
        ref,
        graphicsPath: folders
      })
      return res
    }

    const image = await lookUpLocal(target, location ?? null, ref, folders)
    if (!image) return { found: false as const }
    const st = await fs.stat(image.file).catch(() => null)
    if (!st?.isFile() || st.size > MAX_IMAGE_BYTES) return { found: false as const }
    return { found: true as const, path: image.path, size: st.size, mtimeMs: st.mtimeMs }
  })

  orca.panels.handle('image.read', async (input) => {
    const { sessionId, location, ref, graphicsPath = [], offset, drawPdf } = fields(input)
    if (!isCount(offset)) fail('invalid_params', 'offset must be a byte offset')
    if (typeof ref !== 'string' || ref === '' || ref.includes('\0')) fail('invalid_params', 'ref must be a path')
    if (!Array.isArray(graphicsPath)) fail('invalid_params', 'graphicsPath must be a list')
    const target = await deps.resolveTarget({ sessionId, location: location ?? null })
    if (!target) return { found: false as const }
    const folders = graphicsPath.filter((f): f is string => typeof f === 'string' && !f.includes('\0')).slice(0, MAX_GRAPHICS_PATHS)

    if (target.transport.kind === 'ssh' && target.transport.execHelper) {
      const texDir = resolveTexDir(target, location ?? null)
      const relTexDir = path.posix.relative(target.projectDir, texDir)
      return target.transport.execHelper<
        | { found: false }
        | { found: true; path: string; mime: string; size: number; mtimeMs: number; data: string; next: number | null }
      >('read_binary', {
        workspaceRoot: target.projectDir,
        texDirRel: relTexDir === '' || !relTexDir.startsWith('..') ? relTexDir : '',
        ref,
        graphicsPath: folders,
        offset,
        chunkBytes: READ_CHUNK_BYTES,
        drawPdf: drawPdf === true
      })
    }

    const image = await lookUpLocal(target, location ?? null, ref, folders)
    if (!image) return { found: false as const }
    const handle = await fs.open(image.file, 'r').catch(() => null)
    if (!handle) return { found: false as const }
    try {
      const st = await handle.stat().catch(() => null)
      if (!st?.isFile() || st.size > MAX_IMAGE_BYTES) return { found: false as const }
      if (image.mime === 'application/pdf' && drawPdf === true) {
        const svg = await pdfs.svg(image.file, st)
        if (svg) {
          if (offset > svg.length) fail('invalid_params', `offset is past the end (${svg.length} bytes)`)
          const end = Math.min(svg.length, offset + READ_CHUNK_BYTES)
          return {
            found: true as const,
            path: image.path,
            mime: 'image/svg+xml',
            size: st.size,
            mtimeMs: st.mtimeMs,
            data: svg.subarray(offset, end).toString('base64'),
            next: end < svg.length ? end : null
          }
        }
      }
      if (offset > st.size) fail('invalid_params', `offset is past the end (${st.size} bytes)`)
      const wanted = image.mime === 'application/pdf' ? 0 : st.size - offset
      const buffer = Buffer.alloc(Math.min(READ_CHUNK_BYTES, wanted))
      const { bytesRead } = buffer.length > 0 ? await handle.read(buffer, 0, buffer.length, offset) : { bytesRead: 0 }
      const end = offset + bytesRead
      return {
        found: true as const,
        path: image.path,
        mime: image.mime,
        size: st.size,
        mtimeMs: st.mtimeMs,
        data: buffer.subarray(0, bytesRead).toString('base64'),
        next: wanted > 0 && end < st.size ? end : null
      }
    } finally {
      await handle.close()
    }
  })

  // Keep unused import check clean if isInsidePosix is used by transport/peers
  void isInsidePosix
}
