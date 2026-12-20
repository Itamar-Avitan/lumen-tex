// SPDX-License-Identifier: MIT
// Portions derived from wooseungw/rich-tex-editor (MIT, © 2026 Seungwoo Woo); modified for Lumen TeX.

import type { ImageLoader, LoadedImage } from './editor/image-loader'
import { uiText } from './i18n/index'
import { IMAGE_EXTENSIONS, MAX_IMAGE_BYTES, type TexLocation, UPLOAD_CHUNK_BYTES } from './protocol'
import { sha256Hex } from './sha256'
import { formatShortcut } from './shortcuts'

/**
 * The editor's side of the image worker: resolves where the active .tex file lives (local or
 * remote SSH via sessionId/location), loads referenced images into `blob:` URLs, and uploads
 * dropped or pasted images next to it.
 */

const encoder = new TextEncoder()

function toBase64(bytes: Uint8Array): string {
  let binary = ''
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  }
  return btoa(binary)
}

function fromBase64(data: string): Uint8Array {
  const binary = atob(data)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
  return bytes
}

function normalizeRelDir(dir: string): string {
  const clean = dir.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '')
  return clean === '.' ? '' : clean
}

function dirOfFileRel(fileRel: string): string {
  const clean = fileRel.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '')
  const idx = clean.lastIndexOf('/')
  return idx === -1 ? '' : clean.slice(0, idx)
}

function baseNameOfFileRel(fileRel: string): string {
  const clean = fileRel.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '')
  const idx = clean.lastIndexOf('/')
  return idx === -1 ? clean : clean.slice(idx + 1)
}

/** Changes whenever the file a ref resolves to is replaced, rewritten or swapped for another. */
const stampOf = (found: { path: string; size: number; mtimeMs: number }) => `${found.path}|${found.size}|${found.mtimeMs}`

/** An error the person should see, with the worker's code when there is one. */
export class ImageError extends Error {
  constructor(
    message: string,
    readonly code: string
  ) {
    super(message)
  }
}

function codeOf(err: unknown): string {
  const code = err && typeof err === 'object' && 'code' in err ? String((err as { code: unknown }).code) : 'action_failed'
  if (code !== 'action_failed') return code
  const message = err instanceof Error ? err.message : ''
  return /^([a-z_]+):/.exec(message)?.[1] ?? code
}

export const isImageFile = (file: File) => {
  if (file.type.startsWith('image/') || file.type === 'application/pdf') return true
  const ext = file.name.split('.').pop()?.toLowerCase() ?? ''
  return (IMAGE_EXTENSIONS as readonly string[]).includes(ext)
}

const EXTENSION_BY_TYPE: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
  'image/svg+xml': 'svg',
  'application/pdf': 'pdf'
}

/** A file name for an image, giving pasted screenshots (named `image.png`) a dated one. */
export function imageName(file: File, pasted: boolean): string {
  const ext = file.name.includes('.') ? file.name.split('.').pop()!.toLowerCase() : (EXTENSION_BY_TYPE[file.type] ?? 'png')
  if (!pasted && file.name) return file.name
  const d = new Date()
  const pad = (n: number) => String(n).padStart(2, '0')
  return `pasted-${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}.${ext}`
}

export class ImageStore implements ImageLoader {
  private location: TexLocation | null = null
  private pendingDir: string | null = null
  private pendingFile: string | null = null
  private sessionId: string | undefined
  private locatedFor: string | null = null
  private locating: Promise<TexLocation | null> | null = null
  private attachWaiter: Promise<void> | null = null
  private resolveAttachWaiter: (() => void) | null = null
  private readonly images = new Map<string, LoadedImage | null>()
  private readonly scopedImages = new Map<string, LoadedImage | null>()
  /** What each loaded ref was on disk (`path|size|mtime`), to notice it being redrawn. */
  private readonly stamps = new Map<string, string>()
  private readonly pending = new Map<string, Promise<LoadedImage | null>>()
  private readonly scopedPending = new Map<string, Promise<LoadedImage | null>>()
  private checking = false
  private graphicsPath: string[] = []
  private available = true
  private destroyed = false
  generation = 0
  /** Called after the generation rises. */
  onChange: (() => void) | null = null
  /** Whether PDF figures may be drawn (with the TeX tools, as pictures are). */
  drawPdf: () => boolean = () => false

  private bump(): void {
    this.generation++
    this.onChange?.()
  }

  /**
   * `text` gives the active document as it is now; `getSessionId` optionally provides the active
   * worker compile/project `sessionId` (used for both local and remote SSH workspaces).
   */
  constructor(
    private readonly text: () => string,
    private readonly getSessionId?: () => string | undefined
  ) {}

  private activeSessionId(): string | undefined {
    return this.getSessionId?.() ?? this.sessionId
  }

  /** Defers `tex.locate` / `image.read` while `latex.attach` is in flight so boot does not race SSH. */
  beginAttach(): void {
    if (this.destroyed || this.attachWaiter) return
    this.attachWaiter = new Promise<void>((resolve) => {
      this.resolveAttachWaiter = resolve
    })
  }

  /** Releases any pending image or picture lookups waiting for `latex.attach` to finish. */
  finishAttach(): void {
    const done = this.resolveAttachWaiter
    this.attachWaiter = null
    this.resolveAttachWaiter = null
    done?.()
  }

  /** Sets or clears the active worker session ID (e.g. after `latex.attach`). */
  setSessionId(sessionId: string | null | undefined): void {
    const next = sessionId || undefined
    if (next === this.sessionId) return
    this.sessionId = next
    if (next && this.pendingDir !== null && !this.location) {
      this.location = { root: '', dir: this.pendingDir, file: this.pendingFile ?? 'main.tex' }
    }
    if (next && this.images.size > 0) this.reload()
  }

  /**
   * Updates the active `.tex` folder (or full `TexLocation`) when switching files in the project
   * sidebar so relative `\includegraphics` and TikZ paths resolve from the active file's folder.
   */
  setLocation(dirOrLocation: string | TexLocation | null, file?: string): void {
    let next: TexLocation | null = null
    if (dirOrLocation === null) {
      this.pendingDir = null
      this.pendingFile = null
      next = null
    } else if (typeof dirOrLocation === 'string') {
      const normalized = normalizeRelDir(dirOrLocation)
      this.pendingDir = normalized
      if (file !== undefined) this.pendingFile = file
      if (this.location) {
        next = {
          ...this.location,
          dir: normalized,
          ...(file !== undefined ? { file } : {})
        }
      } else if (this.activeSessionId()) {
        next = { root: '', dir: normalized, file: file ?? this.pendingFile ?? 'main.tex' }
      } else {
        return
      }
    } else {
      const normalized = normalizeRelDir(dirOrLocation.dir)
      this.pendingDir = normalized
      this.pendingFile = dirOrLocation.file
      next = { ...dirOrLocation, dir: normalized }
    }

    const same =
      this.location?.root === next?.root &&
      this.location?.dir === next?.dir &&
      this.location?.file === next?.file &&
      this.location?.workspaceId === next?.workspaceId &&
      this.location?.hostId === next?.hostId
    if (same) return

    this.location = next
    this.locatedFor = null
    this.pending.clear()
    this.scopedPending.clear()
    for (const ref of [...this.images.keys()]) this.forget(ref)
    for (const key of [...this.scopedImages.keys()]) this.forgetScoped(key)
    this.bump()
  }

  /** Where the file was found on disk, or null (not yet, unsaved edits, or another host). */
  locationNow(): TexLocation | null {
    return this.location
  }

  /** The `\graphicspath` folders as last set. */
  graphicsPathNow(): string[] {
    return this.graphicsPath
  }

  setGraphicsPath(paths: string[]): void {
    if (paths.join('\u0000') === this.graphicsPath.join('\u0000')) return
    this.graphicsPath = paths
    // Folders changed: images not found before may resolve now.
    for (const [ref, image] of this.images) if (image === null) this.forget(ref)
    for (const [key, image] of this.scopedImages) if (image === null) this.forgetScoped(key)
    this.bump()
  }

  /** Finds the open file once; until it matches a file on disk (unsaved edits) it tries again.
   *  Calls made while a search runs share it. */
  async locate(): Promise<TexLocation | null> {
    if (this.destroyed || this.location || !this.available) return this.location
    if (this.attachWaiter) {
      await this.attachWaiter
      if (this.destroyed || this.location || !this.available) return this.location
    }
    if (this.activeSessionId() && this.pendingDir !== null) {
      this.location = { root: '', dir: this.pendingDir, file: this.pendingFile ?? 'main.tex' }
      return this.location
    }
    this.locating ??= this.search().finally(() => {
      this.locating = null
    })
    return this.locating
  }

  private async search(): Promise<TexLocation | null> {
    const text = this.text()
    const bytes = encoder.encode(text)
    const sha256 = await sha256Hex(bytes)
    if (this.locatedFor === sha256) return this.location
    this.locatedFor = sha256
    try {
      const { location } = await orca.plugin.request(
        'tex.locate',
        { sha256, bytes: bytes.length, ...(bytes.length <= 32768 ? { text } : {}) },
        { timeoutMs: 30000 }
      )
      if (location) {
        this.location =
          this.pendingDir !== null
            ? {
                ...location,
                dir: this.pendingDir,
                ...(this.pendingFile ? { file: this.pendingFile } : {})
              }
            : location
      } else if (this.activeSessionId() && this.pendingDir !== null) {
        this.location = { root: '', dir: this.pendingDir, file: this.pendingFile ?? 'main.tex' }
      }
      if (this.location && this.generation > 0) this.bump()
    } catch (err) {
      console.warn('Lumen TeX: could not find the .tex file on disk', err)
      if (codeOf(err) === 'unavailable') this.available = false
    }
    return this.location
  }

  cached(ref: string): LoadedImage | null | undefined {
    return this.images.get(ref)
  }

  /**
   * Asks the disk (or SSH remote) again about every image looked up so far: one that was redrawn,
   * appeared or went away is dropped and loads again. Nothing redraws unless something changed.
   */
  async revalidate(): Promise<void> {
    if (this.destroyed || !this.available || this.checking || this.images.size === 0) return
    this.checking = true
    let changed = false
    try {
      const location = this.location
      const sessionId = this.activeSessionId()
      if (!sessionId && !location) return
      for (const [ref, image] of [...this.images]) {
        if (this.destroyed) return
        let answer
        try {
          answer = await orca.plugin.request(
            'image.stat',
            { ...(sessionId ? { sessionId } : {}), location, ref, graphicsPath: this.graphicsPath },
            { timeoutMs: 30000 }
          )
        } catch (err) {
          if (codeOf(err) === 'unavailable') {
            this.available = false
            return
          }
          continue
        }
        if (this.destroyed || this.images.get(ref) !== image) continue
        const now = answer.found ? stampOf(answer) : null
        const known = this.stamps.get(ref)
        if (known === undefined) {
          if (image && now !== null) {
            this.stamps.set(ref, now)
            continue
          }
          if (!image && now === null) continue
        } else if (now === known) continue
        this.forget(ref)
        changed = true
      }
    } finally {
      this.checking = false
      if (!this.destroyed && changed) this.bump()
    }
  }

  /** Loads every image again (drawing PDFs was turned on or off, or file switched). */
  reload(): void {
    for (const ref of [...this.images.keys()]) this.forget(ref)
    for (const key of [...this.scopedImages.keys()]) this.forgetScoped(key)
    this.bump()
  }

  private forget(ref: string): void {
    const image = this.images.get(ref)
    this.images.delete(ref)
    this.stamps.delete(ref)
    if (image?.url) URL.revokeObjectURL(image.url)
  }

  private forgetScoped(key: string): void {
    const image = this.scopedImages.get(key)
    this.scopedImages.delete(key)
    if (image?.url) URL.revokeObjectURL(image.url)
  }

  /** Revokes all cached `blob:` URLs and clears pending state. */
  destroy(): void {
    if (this.destroyed) return
    this.destroyed = true
    this.available = false
    this.onChange = null
    this.location = null
    this.locating = null
    this.finishAttach()
    this.pending.clear()
    this.scopedPending.clear()
    for (const ref of [...this.images.keys()]) this.forget(ref)
    for (const key of [...this.scopedImages.keys()]) this.forgetScoped(key)
    this.stamps.clear()
  }

  load(ref: string, baseFile?: string): Promise<LoadedImage | null> {
    if (this.destroyed) return Promise.resolve(null)
    if (baseFile) {
      const targetDir = normalizeRelDir(dirOfFileRel(baseFile))
      const activeDir = this.location?.dir ?? this.pendingDir ?? ''
      if (targetDir !== activeDir) {
        const scopedKey = `${targetDir}\0${ref}`
        const knownScoped = this.scopedImages.get(scopedKey)
        if (knownScoped !== undefined) return Promise.resolve(knownScoped)
        let scopedPromise = this.scopedPending.get(scopedKey)
        if (!scopedPromise) {
          const requestedLocation = this.location
          const scopedLoc: TexLocation = {
            ...(this.location ?? { root: '', dir: targetDir, file: baseNameOfFileRel(baseFile) }),
            dir: targetDir,
            file: baseNameOfFileRel(baseFile)
          }
          scopedPromise = this.readWithLocation(ref, scopedLoc, false).then(
            (image) => {
              this.scopedPending.delete(scopedKey)
              if (this.destroyed || this.location !== requestedLocation) {
                if (image?.url) URL.revokeObjectURL(image.url)
                return null
              }
              if (image || this.location || this.activeSessionId()) this.scopedImages.set(scopedKey, image)
              return image
            },
            () => {
              this.scopedPending.delete(scopedKey)
              return null
            }
          )
          this.scopedPending.set(scopedKey, scopedPromise)
        }
        return scopedPromise
      }
    }

    const known = this.images.get(ref)
    if (known !== undefined) return Promise.resolve(known)
    let promise = this.pending.get(ref)
    if (!promise) {
      const requestedLocation = this.location
      promise = this.read(ref, requestedLocation).then(
        (image) => {
          this.pending.delete(ref)
          if (this.destroyed || this.location !== requestedLocation) {
            if (image?.url) URL.revokeObjectURL(image.url)
            return null
          }
          if (image || this.location || this.activeSessionId()) this.images.set(ref, image)
          return image
        },
        (err: unknown) => {
          console.warn(`Lumen TeX: could not load ${ref}`, err)
          this.pending.delete(ref)
          if (this.location && this.stamps.has(ref)) this.images.set(ref, null)
          return null
        }
      )
      this.pending.set(ref, promise)
    }
    return promise
  }

  private async read(ref: string, requestedLocation: TexLocation | null): Promise<LoadedImage | null> {
    if (!this.available) return null
    if (this.attachWaiter) {
      await this.attachWaiter
      if (this.destroyed || !this.available) return null
      if (this.location !== requestedLocation) return null
    }
    const location = await this.locate()
    const sessionId = this.activeSessionId()
    const effectiveLocation =
      location ?? (sessionId ? { root: '', dir: this.pendingDir ?? '', file: this.pendingFile ?? 'main.tex' } : null)
    if (!sessionId && !effectiveLocation) return null
    return this.readWithLocation(ref, effectiveLocation, true)
  }

  private async readWithLocation(ref: string, location: TexLocation | null, recordStamp: boolean): Promise<LoadedImage | null> {
    if (!this.available) return null
    if (this.attachWaiter) {
      await this.attachWaiter
      if (this.destroyed || !this.available) return null
    }
    const sessionId = this.activeSessionId()
    if (!sessionId && !location) return null
    const chunks: Uint8Array[] = []
    let offset = 0
    let mime = ''
    let path = ''
    let stamp: string | null = null
    if (recordStamp) this.stamps.delete(ref)
    for (;;) {
      const answer = await orca.plugin.request(
        'image.read',
        { ...(sessionId ? { sessionId } : {}), location, ref, graphicsPath: this.graphicsPath, offset, drawPdf: this.drawPdf() },
        { timeoutMs: 30000 }
      )
      if (!answer.found) return null
      mime = answer.mime
      path = answer.path
      const now = stampOf(answer)
      if (recordStamp) {
        if (stamp === null) this.stamps.set(ref, (stamp = now))
        else if (now !== stamp) throw new Error(`${ref} changed while it was read`)
      }
      if (mime === 'application/pdf') return { url: null, path, mime }
      chunks.push(fromBase64(answer.data))
      if (answer.next === null) break
      offset = answer.next
    }
    const url = URL.createObjectURL(new Blob(chunks as BlobPart[], { type: mime }))
    return { url, path, mime }
  }

  /** Saves an image under `figures/` next to the active .tex file; answers the `\includegraphics` path. */
  async save(file: File, name: string, onProgress?: (fraction: number) => void): Promise<string> {
    if (file.size > MAX_IMAGE_BYTES) {
      throw new ImageError(uiText('imageTooLarge', { name, mb: MAX_IMAGE_BYTES / 1024 / 1024 }), 'too_large')
    }
    const location = await this.locate()
    const sessionId = this.activeSessionId()
    const effectiveLocation =
      location ?? (sessionId ? { root: '', dir: this.pendingDir ?? '', file: this.pendingFile ?? 'main.tex' } : null)
    if (!effectiveLocation && !sessionId) {
      throw new ImageError(uiText('saveTexFirst', { shortcut: formatShortcut('save') }), 'not_located')
    }
    const bytes = new Uint8Array(await file.arrayBuffer())
    try {
      const { uploadId } = await orca.plugin.request(
        'image.begin',
        { ...(sessionId ? { sessionId } : {}), location: effectiveLocation, folder: 'figures', name, bytes: bytes.length },
        { timeoutMs: 30000 }
      )
      for (let index = 0, at = 0; at < bytes.length; index++, at += UPLOAD_CHUNK_BYTES) {
        const data = toBase64(bytes.subarray(at, at + UPLOAD_CHUNK_BYTES))
        await orca.plugin.request('image.chunk', { uploadId, index, data }, { timeoutMs: 30000 })
        onProgress?.(Math.min(1, (at + UPLOAD_CHUNK_BYTES) / bytes.length))
      }
      const { path } = await orca.plugin.request('image.commit', { uploadId }, { timeoutMs: 30000 })
      if (this.destroyed) return path
      const url = file.type === 'application/pdf' ? null : URL.createObjectURL(file)
      const named = this.images.has(path)
      this.forget(path)
      this.images.set(path, { url, path, mime: file.type })
      if (named) this.bump()
      return path
    } catch (err) {
      throw new ImageError(uiText('couldNotSave', { name }), codeOf(err))
    }
  }
}
