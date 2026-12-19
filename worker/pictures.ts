// SPDX-License-Identifier: MIT
// Portions derived from wooseungw/rich-tex-editor (MIT, © 2026 Seungwoo Woo); modified for Lumen TeX.
// Inline TikZ/TeX SVG picture rendering & caching across both Local and SSH workspaces.
import type { OrcaWorkerApi } from 'orca/worker'
import { createHash } from 'node:crypto'
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import {
  MAX_TEXT_CHARS,
  PICTURE_CHUNK_CHARS,
  TEXT_CHUNK_CHARS,
  type PictureAnswer,
  type SnippetMode,
  type TexLocation,
  type TextRef
} from '../src/protocol'
import { fail, type ResolvedTarget } from './files'
import { cacheFolder, JobQueue, keyOf, PictureCache, type Picture } from './tex/picture/cache'
import { compilePicture, type CompileResult } from './tex/picture/compile'
import { chooseEngine, documentClass, magicEngine, type EngineChoice } from './tex/picture/engine'
import { findLatexmkrc, type RootFinder } from './tex/picture/root'
import { sanitizeSvg } from './tex/picture/svg'
import { pdfConverter } from './tex/picture/toolchain'
import type { ToolchainCache } from './tex/picture/tools'

const PICTURE_VERSION = 1
const MODES: readonly SnippetMode[] = ['block', 'inline', 'display-math', 'inline-math']
const TEXT_STORE_CHARS = 32 * 1024 * 1024
const MAX_PARTIAL_TEXTS = 16
const MAX_GRAPHICS_PATHS = 32
const FAILURE_TTL_MS = 10 * 60 * 1000
const JOB_DEADLINE_MS = 95 * 1000

const sha256 = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex')
const isSha = (value: unknown): value is string => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value)
const inside = (root: string, file: string) => file === root || file.startsWith(root + path.sep)

export interface PicturesDeps {
  resolveTarget(input: { sessionId?: string; location?: TexLocation | null }): Promise<ResolvedTarget | null>
  roots: RootFinder
  toolchains: ToolchainCache
}

export function registerPictures(orca: OrcaWorkerApi, deps: PicturesDeps): void {
  const texts = new Map<string, string>()
  let textChars = 0
  const partial = new Map<string, { count: number; parts: Array<string | undefined>; received: number; touched: number }>()
  const cache = new PictureCache(cacheFolder())
  const failures = new Map<string, { at: number; answer: PictureAnswer; deps: CompileResult['deps']; isRemote: boolean }>()
  const queue = new JobQueue<CompileResult>(Math.max(1, Math.min(3, Math.floor(os.cpus().length / 2))))
  void cache.prune()

  const toolchain = (refresh = false) => deps.toolchains.get(refresh)

  function remember(text: string): string {
    const key = sha256(text)
    if (!texts.has(key)) {
      texts.set(key, text)
      textChars += text.length
      for (const [k, t] of texts) {
        if (textChars <= TEXT_STORE_CHARS) break
        texts.delete(k)
        textChars -= t.length
      }
    }
    return key
  }

  function resolveTextRef(ref: unknown, what: string): string | null {
    if (typeof ref !== 'object' || ref === null) fail('invalid_params', `${what} must be { sha256, text? }`)
    const { sha256: hash, text } = ref as TextRef
    if (!isSha(hash)) fail('invalid_params', `${what}.sha256 must be 64 lowercase hex digits`)
    if (text !== undefined) {
      if (typeof text !== 'string' || text.length > MAX_TEXT_CHARS) {
        fail('invalid_params', `${what}.text must be a string of at most ${MAX_TEXT_CHARS} characters`)
      }
      if (sha256(text) !== hash) fail('invalid_params', `${what}.text does not match its sha256`)
      remember(text)
      return text
    }
    const known = texts.get(hash)
    if (known !== undefined) {
      texts.delete(hash)
      texts.set(hash, known)
      return known
    }
    return null
  }

  orca.panels.handle('tex.tools', async (input) => {
    const req = (input && typeof input === 'object' ? input : {}) as { refresh?: unknown; sessionId?: string }
    const refresh = req.refresh === true
    if (typeof req.sessionId === 'string') {
      const target = await deps.resolveTarget({ sessionId: req.sessionId }).catch(() => null)
      if (target && target.transport.kind === 'ssh') {
        const info = await target.transport.detectTools('')
        const engines = (['pdflatex', 'xelatex', 'lualatex'] as const).filter((e) => Boolean(info.tools[e]))
        const converter = info.tools.pdftocairo ? 'pdftocairo' : info.tools.mutool ? 'mutool' : null
        const found = engines.length > 0 && (Boolean(info.tools.dvisvgm) || Boolean(converter))
        return {
          found,
          distribution: String((info.tex as { kind?: string })?.kind ?? 'Remote TeX'),
          engines,
          converter,
          postscript: Boolean(info.tools.dvisvgm),
          message: engines.length === 0 ? 'No TeX installation was found on remote host' : !found ? 'dvisvgm was not found on remote host' : null
        }
      }
    }
    const t = await toolchain(refresh)
    const engines = (['latex', 'xelatex', 'lualatex', 'platex', 'uplatex'] as const)
      .filter((e) => t.bin[e])
      .map((e) => (e === 'latex' ? 'pdflatex' : e))
    const converter = pdfConverter(t)?.kind ?? null
    const found = engines.length > 0 && (Boolean(t.bin.dvisvgm) || Boolean(converter))
    const message = engines.length === 0 ? 'No TeX installation was found' : !found ? 'dvisvgm was not found' : null
    return { found, distribution: t.distribution, engines, converter, postscript: t.postscript, message }
  })

  orca.panels.handle('text.put', async (input) => {
    if (typeof input !== 'object' || input === null) fail('invalid_params', 'expected an object')
    const { sha256: hash, index, count, data } = input as { sha256?: unknown; index?: unknown; count?: unknown; data?: unknown }
    if (!isSha(hash)) fail('invalid_params', 'sha256 must be 64 lowercase hex digits')
    if (!Number.isSafeInteger(count) || (count as number) < 1 || (count as number) * TEXT_CHUNK_CHARS > MAX_TEXT_CHARS + TEXT_CHUNK_CHARS) {
      fail('invalid_params', 'count is out of range')
    }
    if (!Number.isSafeInteger(index) || (index as number) < 0 || (index as number) >= (count as number)) {
      fail('invalid_params', 'index is out of range')
    }
    if (typeof data !== 'string' || data.length > TEXT_CHUNK_CHARS) {
      fail('invalid_params', `data must be at most ${TEXT_CHUNK_CHARS} characters`)
    }
    if (texts.has(hash)) return { complete: true }
    const now = Date.now()
    for (const [k, p] of partial) if (now - p.touched > 120000) partial.delete(k)
    let entry = partial.get(hash)
    if (!entry || entry.count !== count) {
      if (!entry && partial.size >= MAX_PARTIAL_TEXTS) fail('rate_limited', 'too many texts in progress')
      entry = { count: count as number, parts: new Array<string | undefined>(count as number), received: 0, touched: now }
      partial.set(hash, entry)
    }
    entry.touched = now
    if (entry.parts[index as number] === undefined) entry.received++
    entry.parts[index as number] = data
    if (entry.received < entry.count) return { complete: false }
    partial.delete(hash)
    const text = entry.parts.join('')
    if (sha256(text) !== hash) fail('invalid_params', 'the chunks do not match their sha256')
    remember(text)
    return { complete: true }
  })

  orca.panels.handle('picture.render', async (input, context): Promise<PictureAnswer> => {
    if (typeof input !== 'object' || input === null) fail('invalid_params', 'expected an object')
    const { sessionId, location, preamble: preambleRef, snippet: snippetRef, mode, graphicsPath = [], force, allowLua } = input as {
      sessionId?: string
      location?: TexLocation | null
      preamble?: unknown
      snippet?: unknown
      mode?: unknown
      graphicsPath?: unknown
      force?: unknown
      allowLua?: unknown
    }
    if (location && (typeof location.file !== 'string' || !/^[^/\\\0]+$/.test(location.file) || location.file === '..')) {
      fail('invalid_params', 'file must be a file name')
    }
    if (!MODES.includes(mode as SnippetMode)) fail('invalid_params', `mode must be one of ${MODES.join(', ')}`)
    if (!Array.isArray(graphicsPath)) fail('invalid_params', 'graphicsPath must be a list')

    const head = resolveTextRef(preambleRef, 'preamble')
    const snippet = resolveTextRef(snippetRef, 'snippet')
    const missing = [
      head === null ? (preambleRef as TextRef).sha256 : null,
      snippet === null ? (snippetRef as TextRef).sha256 : null
    ].filter((x): x is string => x !== null)
    if (missing.length || head === null || snippet === null) return { status: 'missing', missing }
    if (!snippet.trim()) fail('invalid_params', 'snippet is empty')

    const target = await deps.resolveTarget({ sessionId, location: location ?? null }).catch(() => null)
    const safeGraphicsPath = (graphicsPath as unknown[]).filter((g): g is string => typeof g === 'string' && !g.includes('\0')).slice(0, MAX_GRAPHICS_PATHS)

    // Remote SSH path: execute render_picture on the remote host via SshTransport.execHelper
    if (target && target.transport.kind === 'ssh' && target.transport.execHelper) {
      const remoteKey = keyOf([
        PICTURE_VERSION,
        'ssh',
        target.hostKey ?? target.workspace?.hostId ?? 'ssh',
        target.workspaceId ?? target.workspace?.id ?? '',
        target.projectDir,
        location?.dir ?? '',
        location?.file ?? '',
        mode,
        head,
        snippet,
        safeGraphicsPath,
        allowLua === true
      ])
      if (force !== true) {
        const cached = await cache.get(remoteKey)
        if (cached) return drawnAnswer(cached, false)
        const failed = failures.get(remoteKey)
        if (failed && Date.now() - failed.at < FAILURE_TTL_MS) return failed.answer
      }
      failures.delete(remoteKey)

      const remoteRes = await target.transport.execHelper<PictureAnswer & { svgFull?: string }>(
        'render_picture',
        {
          workspaceRoot: target.projectDir,
          texDirRel: location?.dir ?? '',
          file: location?.file ?? '',
          preamble: head,
          snippet,
          mode,
          graphicsPath: safeGraphicsPath,
          allowLua: allowLua === true
        },
        { signal: context?.signal, timeoutMs: JOB_DEADLINE_MS }
      )
      if (remoteRes.status === 'drawn') {
        const rawSvg = remoteRes.svgFull ?? remoteRes.svg ?? ''
        const svg = rawSvg ? sanitizeSvg(rawSvg) : ''
        if (!svg || !/<svg\b/i.test(svg)) {
          return {
            status: 'failed',
            key: remoteKey,
            reason: 'error',
            message: 'Remote picture returned invalid or unsafe SVG',
            where: 'other',
            line: null,
            file: null,
            context: '',
            label: remoteRes.label ?? 'remote',
            notes: remoteRes.notes ?? [],
            wantsLua: Boolean(remoteRes.wantsLua)
          }
        }
        const pic: Picture = {
          key: remoteKey,
          svg,
          width: remoteRes.width,
          height: remoteRes.height,
          depth: remoteRes.depth,
          fontSize: remoteRes.fontSize,
          label: remoteRes.label,
          notes: remoteRes.notes,
          deps: []
        }
        await cache.put(pic)
        return drawnAnswer(pic, remoteRes.wantsLua)
      }
      if (remoteRes.status === 'failed' && (remoteRes.reason === 'error' || remoteRes.reason === 'timeout')) {
        failures.set(remoteKey, { at: Date.now(), answer: remoteRes, deps: [], isRemote: true })
        if (failures.size > 256) failures.delete(failures.keys().next().value as string)
      }
      return remoteRes
    }

    // Local compilation path
    const texInputs: string[] = []
    const cls = documentClass(head)
    let preamble = cls && cls !== 'subfiles' ? head : ''
    let engineText = head
    let latexmkrc: string | null = null
    if (target && location) {
      const realRoot = await fs.realpath(target.projectDir).catch(() => null)
      const texDir = path.join(target.projectDir, ...location.dir.split('/').filter(Boolean))
      const realDir = await fs.realpath(texDir).catch(() => null)
      if (realRoot && realDir && inside(realRoot, realDir)) {
        if (!preamble) {
          const root = await deps.roots.find(realRoot, path.join(realDir, location.file), head)
          if (root) {
            preamble = root.preamble
            engineText = magicEngine(head) ? head : root.text
            texInputs.push(path.dirname(root.file))
          }
        }
        if (!texInputs.includes(realDir)) texInputs.push(realDir)
        latexmkrc = await findLatexmkrc(realRoot, texInputs[0])
        for (const folder of safeGraphicsPath) {
          if (!folder) continue
          const abs = path.resolve(texInputs[0], folder)
          const real = await fs.realpath(abs).catch(() => null)
          if (real && inside(realRoot, real) && !texInputs.includes(real)) texInputs.push(real)
        }
      }
    }

    for (let i = texInputs.length - 1; i >= 0; i--) if (!texInputs[i] || texInputs[i].includes('\0')) texInputs.splice(i, 1)
    const tools = await toolchain()
    let engine: EngineChoice = chooseEngine({ text: engineText, preamble, latexmkrc })
    const wantsLua = engine.engine === 'lualatex' && allowLua !== true
    if (wantsLua) engine = { engine: 'xelatex', reason: 'LuaLaTeX not allowed' }
    const key = keyOf([PICTURE_VERSION, tools.distribution, Object.keys(tools.bin).sort(), engine.engine, mode, preamble, snippet, texInputs])
    const deadline = Date.now() + JOB_DEADLINE_MS

    if (force !== true) {
      const cached = await cache.get(key)
      if (cached) return drawnAnswer(cached, wantsLua)
      const failed = failures.get(key)
      if (failed && Date.now() - failed.at < FAILURE_TTL_MS && !(await changedDeps(failed.deps))) return failed.answer
    }
    failures.delete(key)

    const result = await queue.run(
      key,
      (signal) => compilePicture({ preamble, snippet, mode: mode as SnippetMode, engine, texInputs, tools, signal, deadline }),
      context?.signal
    )
    if (result.ok) {
      const picture: Picture = {
        key,
        svg: result.drawn.svg,
        width: result.drawn.width,
        height: result.drawn.height,
        depth: result.drawn.depth,
        fontSize: result.fontSize,
        label: engine.reason !== 'default' ? `${result.label} (${engine.reason})` : result.label,
        notes: result.notes,
        deps: result.deps
      }
      await cache.put(picture)
      return drawnAnswer(picture, wantsLua)
    }
    if (result.reason === 'unavailable') return { status: 'unavailable', message: result.message }
    const answer: PictureAnswer = {
      status: 'failed',
      key,
      reason: result.reason,
      message: result.message,
      where: result.where,
      line: result.line,
      file: result.file,
      context: result.context,
      label: result.label,
      notes: result.notes,
      wantsLua
    }
    if (result.reason === 'error' || result.reason === 'timeout') {
      failures.set(key, { at: Date.now(), answer, deps: result.deps, isRemote: false })
      if (failures.size > 256) failures.delete(failures.keys().next().value as string)
    }
    return answer
  })

  async function changedDeps(depsList: CompileResult['deps']): Promise<boolean> {
    for (const dep of depsList) {
      const stat = await fs.stat(dep.file).catch(() => null)
      if (!stat || stat.size !== dep.size || stat.mtimeMs !== dep.mtimeMs) return true
    }
    return false
  }

  function drawnAnswer(p: Picture, wantsLua: boolean): PictureAnswer {
    return {
      status: 'drawn',
      key: p.key,
      svg: p.svg.length <= PICTURE_CHUNK_CHARS ? p.svg : null,
      length: p.svg.length,
      width: p.width,
      height: p.height,
      depth: p.depth,
      fontSize: p.fontSize,
      label: p.label,
      notes: p.notes,
      wantsLua
    }
  }

  orca.panels.handle('picture.read', async (input) => {
    if (typeof input !== 'object' || input === null) fail('invalid_params', 'expected an object')
    const { key, offset } = input as { key?: unknown; offset?: unknown }
    if (!isSha(key)) fail('invalid_params', 'key must be 64 lowercase hex digits')
    if (!Number.isSafeInteger(offset) || (offset as number) < 0) fail('invalid_params', 'offset must be a position')
    const picture = cache.peek(key) ?? (await cache.get(key))
    if (!picture) return { found: false, data: '', next: null }
    const start = offset as number
    const end = Math.min(picture.svg.length, start + PICTURE_CHUNK_CHARS)
    return { found: true, data: picture.svg.slice(start, end), next: end < picture.svg.length ? end : null }
  })

  orca.panels.handle('picture.check', async (input) => {
    if (typeof input !== 'object' || input === null) fail('invalid_params', 'expected an object')
    const { keys } = input as { keys?: unknown }
    if (!Array.isArray(keys) || keys.length > 256) fail('invalid_params', 'keys must be a list of at most 256')
    const stale: string[] = []
    for (const key of keys) {
      if (!isSha(key)) continue
      const picture = cache.peek(key)
      if (picture && picture.deps.length && (await changedDeps(picture.deps))) stale.push(key)
    }
    return { stale }
  })
}
