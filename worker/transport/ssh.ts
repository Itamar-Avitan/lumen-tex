// SPDX-License-Identifier: MIT
// Portions derived from shakedm100/orca-latex-preview (MIT, © 2026 Shaked M.); modified for Lumen TeX.
// Remote SSH CompileTransport executing LaTeX and project/git operations on the remote host
// via a cached Python 3 helper over persistent OpenSSH ControlMaster.
import { createHash, type BinaryLike } from 'node:crypto'
import { readFileSync } from 'node:fs'
import * as path from 'node:path'
import { gunzipSync, inflateSync } from 'node:zlib'
import type { Issue, ProjectData } from '../../src/protocol'
import { parseLog } from '../tex/logparse'
import { findRequirements } from '../tex/requirements'
import { forwardOnParsed, inverseOnParsed, parseSynctex, syncForwardBatchOnParsed, type ParsedSynctex } from '../tex/synctex'
import type { TexDistributionInfo } from '../tex/tools'
import type {
  BuildStep,
  BuildSynctexState,
  CompileDocumentParams,
  CompileDocumentResult,
  CompileTransport,
  EngineName,
  ForwardHit,
  HelperOp,
  InverseHit,
  TransportContext,
  WorkspaceEntry
} from './index'
import {
  buildPdfChunkIndex,
  MAX_PDF_INFLATE_BYTES,
  reconstructPdfDelta,
  type PdfChunkIndex,
  type PdfDeltaPayload
} from './pdf-delta'
import {
  createSshProcessTracker,
  disposeSshTracker,
  PersistentSshClient,
  runSshHelper,
  type SshProcessTracker,
  type SshTargetSpec
} from './ssh-connection'
import { resolveSshTarget } from './ssh-resolve'

const posix = path.posix
const MAX_SYNCTEX_GUNZIP_BYTES = 64 * 1024 * 1024

export const IDEMPOTENT_HELPER_OPS: ReadonlySet<HelperOp> = new Set<HelperOp>([
  'ping',
  'probe_tools' as HelperOp,
  'locate',
  'list_tex',
  'read_tex',
  'stat_inputs',
  'resolve_root',
  'choose_engine',
  'scan_project',
  'list_files',
  'read_file',
  'read_files',
  'stat_binary',
  'read_binary',
  'read_out_bbl',
  'git_log',
  'git_diff',
  'git_diff_stat',
  'git_show_file',
  'git_count_lines_batch',
  'collab_probe',
  'review_tree_read',
  'agent_suggestions_read'
])

export const FAST_PERSISTENT_OPS: ReadonlySet<HelperOp> = new Set<HelperOp>([
  'ping',
  'probe_tools' as HelperOp,
  'locate',
  'list_tex',
  'read_tex',
  'stat_inputs',
  'resolve_root',
  'choose_engine',
  'scan_project',
  'list_files',
  'read_file',
  'read_files',
  'stat_binary',
  'read_binary',
  'read_out_bbl',
  'collab_probe',
  'git_log',
  'git_diff_stat',
  'git_show_file',
  'git_count_lines_batch',
  'git_working_changes',
  'git_ignore_read',
  'review_tree_read',
  'agent_suggestions_read'
])

let cachedHelperSrc: string | null = null
function loadHelperSource(): string {
  if (!cachedHelperSrc) {
    try {
      cachedHelperSrc = readFileSync(new URL('./remote-helper.py', import.meta.url), 'utf8')
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err
      cachedHelperSrc = readFileSync(new URL('./transport/remote-helper.py', import.meta.url), 'utf8')
    }
  }
  return cachedHelperSrc
}

const sha256Hex = (text: BinaryLike) => createHash('sha256').update(text).digest('hex')

function mergePosixOverlays(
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

function stripPrefix(file: string, prefix: string | null | undefined): string | null {
  if (!prefix) return null
  const cleanPrefix = posix.normalize(prefix).replace(/\/+$/, '')
  const cleanFile = posix.normalize(file)
  if (cleanFile === cleanPrefix) return ''
  if (cleanFile.startsWith(cleanPrefix + '/')) return cleanFile.slice(cleanPrefix.length + 1)
  return null
}

interface RemotePathOpts {
  rootDir: string
  overlayDir?: string | null
  workDir?: string | null
  mainDir?: string | null
  outDir?: string | null
}

function remapPathToRootDir(rawFile: string, { rootDir, overlayDir, workDir, mainDir, outDir }: RemotePathOpts): string {
  const normRoot = posix.normalize(rootDir)
  let abs = posix.isAbsolute(rawFile) ? posix.normalize(rawFile) : posix.resolve(mainDir || normRoot, rawFile)
  const fromOverlay = stripPrefix(abs, overlayDir)
  if (fromOverlay !== null) abs = posix.join(normRoot, fromOverlay)
  else {
    const fromWork = stripPrefix(abs, workDir)
    if (fromWork !== null) abs = posix.join(normRoot, fromWork)
    else {
      const fromMain = stripPrefix(abs, mainDir)
      if (fromMain !== null) abs = posix.join(normRoot, fromMain)
      else if (stripPrefix(abs, normRoot) === null) {
        const fromOut = stripPrefix(abs, outDir)
        if (fromOut !== null) abs = posix.join(normRoot, fromOut || posix.basename(abs))
      }
    }
  }
  const rel = posix.relative(normRoot, abs)
  return rel.startsWith('..') || posix.isAbsolute(rel) ? abs : rel
}

function remapSynctexInput(input: string, { rootDir, overlayDir, workDir, mainDir }: RemotePathOpts): string {
  let file = posix.isAbsolute(input) ? posix.normalize(input) : posix.resolve(rootDir, input)
  const fromOverlay = stripPrefix(file, overlayDir)
  if (fromOverlay !== null) file = posix.join(rootDir, fromOverlay)
  else {
    const fromWork = stripPrefix(file, workDir)
    if (fromWork !== null) file = posix.join(rootDir, fromWork)
    else {
      const fromMain = stripPrefix(file, mainDir)
      if (fromMain !== null) file = posix.join(rootDir, fromMain)
    }
  }
  if (!posix.extname(file)) file += '.tex'
  return posix.normalize(file)
}

function remoteSystemInfo(platform?: string) {
  if (platform === 'darwin') return { os: 'macos' as const, family: 'macos', name: 'macOS (remote)', sandbox: null }
  return { os: 'linux' as const, family: 'linux', name: 'Linux (remote)', sandbox: null }
}

export interface SshTransportDeps {
  extraTexBinDir?: string
  target?: SshTargetSpec | null
  runHelper?: typeof runSshHelper
  helperSrc?: string | null
  sshConfigPath?: string
  readFile?: (p: string, enc?: BufferEncoding) => Promise<string>
  controlDir?: string | null
  spawnImpl?: typeof import('node:child_process').spawn
  sshBinary?: string
  env?: NodeJS.ProcessEnv | null
}

export interface SshBuildSynctexState extends BuildSynctexState {
  remotePaths?: RemotePathOpts
  result?: { synctexGzBytes?: Buffer | null; remotePaths?: RemotePathOpts }
  _synctexParsed?: { buf: Buffer; data: ParsedSynctex }
}

export class SshTransport implements CompileTransport {
  readonly kind = 'ssh' as const
  workspace: WorkspaceEntry | null
  settings: Record<string, unknown>
  deps: SshTransportDeps
  extraTexBinDir: string
  private fixedTarget: SshTargetSpec | null
  private resolvedTarget: SshTargetSpec | null = null
  private resolvedHostMap: unknown = null
  private runHelperFn: typeof runSshHelper
  private helperSrc: string | null
  private toolInfo: { tools: Record<string, string | null>; dirs: string[]; tex: Record<string, unknown>; platform?: string } | null = null
  private disposed = false
  private readonly activeAbortControllers = new Set<AbortController>()
  private readonly processTracker: SshProcessTracker = createSshProcessTracker()
  private readonly persistentClient: PersistentSshClient = new PersistentSshClient(this.processTracker)
  private readonly syncedOverlayShas = new Map<string, Map<string, string>>()
  private readonly lastPdfCache = new Map<string, PdfChunkIndex>()

  constructor({
    workspace = null,
    settings = {},
    deps = {}
  }: {
    workspace?: WorkspaceEntry | null
    settings?: Record<string, unknown>
    deps?: SshTransportDeps
  } = {}) {
    this.workspace = workspace
    this.settings = settings
    this.deps = deps
    this.extraTexBinDir = String(settings?.texBinDir ?? deps.extraTexBinDir ?? '')
    this.fixedTarget = deps.target ?? null
    this.runHelperFn = deps.runHelper ?? runSshHelper
    this.helperSrc = deps.helperSrc ?? null
  }

  private workspaceRoot(workspace: WorkspaceEntry | null = this.workspace): string {
    const p = workspace?.remote?.path ?? workspace?.path
    if (!p) throw new Error('Remote workspace path is missing.')
    return posix.normalize(String(p).replace(/\\/g, '/'))
  }

  async resolveTarget(workspace: WorkspaceEntry | null = this.workspace): Promise<SshTargetSpec> {
    if (this.fixedTarget) return this.fixedTarget
    const hostMapSetting = this.settings?.remoteHostMap ?? '{}'
    if (this.resolvedTarget && this.resolvedHostMap === hostMapSetting) {
      return this.resolvedTarget
    }
    const ws = workspace as (WorkspaceEntry & { environmentName?: string; endpoints?: Array<{ endpoint?: string }> }) | null
    const target = await resolveSshTarget({
      hostId: ws?.remote?.hostId ?? ws?.hostId,
      environmentName: ws?.remote?.environmentName ?? ws?.environmentName ?? ws?.environment ?? null,
      endpoints: ws?.remote?.endpoints ?? ws?.endpoints ?? [],
      remoteHostMapSetting: hostMapSetting,
      sshConfigPath: this.deps.sshConfigPath,
      readFile: this.deps.readFile
    })
    this.resolvedTarget = target
    this.resolvedHostMap = hostMapSetting
    return target
  }

  async execHelper<T = Record<string, unknown>>(
    op: HelperOp,
    payload: Record<string, unknown> = {},
    { signal, timeoutMs, workspace }: { signal?: AbortSignal; timeoutMs?: number; workspace?: WorkspaceEntry | null } = {}
  ): Promise<T> {
    if (this.disposed) {
      throw Object.assign(new Error('The operation was aborted (SSH transport disposed)'), {
        name: 'AbortError',
        code: 'ABORT_ERR'
      })
    }
    if (signal?.aborted) {
      throw Object.assign(new Error('The operation was aborted'), { name: 'AbortError', code: 'ABORT_ERR' })
    }
    const target = await this.resolveTarget(workspace ?? this.workspace)
    if (this.disposed) {
      throw Object.assign(new Error('The operation was aborted (SSH transport disposed)'), {
        name: 'AbortError',
        code: 'ABORT_ERR'
      })
    }
    const helperSrc = this.helperSrc ?? loadHelperSource()
    const ac = new AbortController()
    this.activeAbortControllers.add(ac)
    const onParentAbort = () => ac.abort()
    signal?.addEventListener('abort', onParentAbort, { once: true })
    try {
      const usePersistent = !this.deps.runHelper && !this.deps.spawnImpl && FAST_PERSISTENT_OPS.has(op)
      const helperOpts = {
        signal: ac.signal,
        timeoutMs,
        controlDir: this.deps.controlDir,
        spawnImpl: this.deps.spawnImpl,
        sshBinary: this.deps.sshBinary,
        env: this.deps.env,
        idempotent: IDEMPOTENT_HELPER_OPS.has(op),
        tracker: this.processTracker
      }
      const res = usePersistent
        ? await this.persistentClient.exec<T & { ok?: boolean; error?: string }>(
            target,
            helperSrc,
            { op, ...payload },
            helperOpts
          )
        : await this.runHelperFn<T & { ok?: boolean; error?: string }>(
            target,
            helperSrc,
            { op, ...payload },
            helperOpts
          )
      if (!res || res.ok === false) {
        throw new Error(res?.error || `Remote helper operation "${op}" failed.`)
      }
      return res
    } finally {
      signal?.removeEventListener('abort', onParentAbort)
      this.activeAbortControllers.delete(ac)
    }
  }

  async detectTools(extraDir = this.extraTexBinDir) {
    this.extraTexBinDir = extraDir ?? ''
    const res = await this.execHelper<{
      tools?: Record<string, string | null>
      dirs?: string[]
      tex?: Record<string, unknown>
      platform?: string
    }>('ping', { extraTexBinDir: this.extraTexBinDir })
    this.toolInfo = {
      tools: res.tools ?? {},
      dirs: res.dirs ?? [],
      tex: res.tex ?? { kind: 'none' },
      platform: res.platform
    }
    return this.toolInfo
  }

  async locateTex(workspace: WorkspaceEntry, query: { sha256: string; bytes: number; text?: string }) {
    const { sha256, bytes, text } = query
    const root = this.workspaceRoot(workspace)
    const sha256Lf = typeof text === 'string' ? sha256Hex(text.replace(/\r\n/g, '\n')) : undefined
    const res = await this.execHelper<{
      results?: Array<{ exact?: Array<{ file: string }>; scored?: Array<{ file: string; score: number }> }>
    }>(
      'locate',
      {
        workspaceRoots: [root],
        sha256,
        sha256Lf,
        bytes,
        text
      },
      { workspace }
    )
    const entry = res.results?.[0] ?? { exact: [], scored: [] }
    return {
      exact: (entry.exact ?? []).map((item) => ({ file: posix.join(root, item.file) })),
      scored: (entry.scored ?? []).map((item) => ({ file: posix.join(root, item.file), score: item.score }))
    }
  }

  async listTexFiles(workspace: WorkspaceEntry) {
    const root = this.workspaceRoot(workspace)
    const res = await this.execHelper<{ files?: string[]; dirs?: string[] }>('list_tex', { workspaceRoot: root }, { workspace })
    return {
      files: (res.files ?? []).map((rel) => posix.join(root, rel)),
      dirs: (res.dirs ?? []).map((rel) => (rel ? posix.join(root, rel) : root))
    }
  }

  async statAndReadTex(workspace: WorkspaceEntry, file: string, maxBytes = 4 * 1024 * 1024) {
    const root = this.workspaceRoot(workspace)
    const rel = posix.relative(root, file)
    if (!rel || rel.startsWith('..') || posix.isAbsolute(rel)) return null
    const res = await this.execHelper<{ found?: boolean; size: number; sha256: string; text: string }>(
      'read_tex',
      { workspaceRoot: root, rel, maxBytes },
      { workspace }
    )
    if (!res.found) return null
    return { size: res.size, sha256: res.sha256, text: res.text }
  }

  async readFiles(
    workspace: WorkspaceEntry,
    relPaths: string[],
    maxBytes = 2 * 1024 * 1024
  ): Promise<Record<string, string | null>> {
    const root = this.workspaceRoot(workspace)
    const res = await this.execHelper<{ files?: Record<string, string | null> }>(
      'read_files',
      { workspaceRoot: root, rels: relPaths, maxBytes },
      { workspace }
    )
    return res.files ?? {}
  }

  async statInputs(workspace: WorkspaceEntry, relPaths: string[] = []) {
    const root = this.workspaceRoot(workspace)
    const res = await this.execHelper<{ stats?: Record<string, { size: number; mtimeMs: number } | null> }>(
      'stat_inputs',
      { workspaceRoot: root, relPaths },
      { workspace }
    )
    return res.stats ?? {}
  }

  async statInputsWithReview(
    workspace: WorkspaceEntry,
    relPaths: string[] = [],
    opts: { reviewDigest?: boolean; agentSuggestions?: boolean } = {}
  ) {
    const root = this.workspaceRoot(workspace)
    const res = await this.execHelper<{
      stats?: Record<string, { size: number; mtimeMs: number } | null>
      reviewDigest?: string | null
      agentSuggestions?: Array<{ name: string; rel: string; size: number; mtimeMs: number }>
    }>(
      'stat_inputs',
      {
        workspaceRoot: root,
        relPaths,
        ...(opts.reviewDigest ? { reviewDigest: true } : {}),
        ...(opts.agentSuggestions ? { agentSuggestions: true } : {})
      },
      { workspace }
    )
    return {
      stats: res.stats ?? {},
      ...(opts.reviewDigest ? { reviewDigest: res.reviewDigest ?? null } : {}),
      ...(opts.agentSuggestions ? { agentSuggestions: res.agentSuggestions ?? [] } : {})
    }
  }

  async resolveRoot(file: string, workspacePath?: string): Promise<string> {
    const root = workspacePath ? posix.normalize(String(workspacePath).replace(/\\/g, '/')) : this.workspaceRoot()
    const fileRel = posix.relative(root, file)
    if (!fileRel || fileRel.startsWith('..') || posix.isAbsolute(fileRel)) return file
    const res = await this.execHelper<{ rootRel?: string }>('resolve_root' as HelperOp, { workspaceRoot: root, fileRel })
    return res.rootRel ? posix.join(root, res.rootRel) : file
  }

  async chooseEngine(root: string, setting: string): Promise<EngineName> {
    if (setting === 'pdflatex' || setting === 'xelatex' || setting === 'lualatex') return setting
    const wsRoot = this.workspace ? this.workspaceRoot(this.workspace) : posix.dirname(root)
    const rootRel = posix.relative(wsRoot, root)
    if (!rootRel || rootRel.startsWith('..') || posix.isAbsolute(rootRel)) return 'pdflatex'
    const res = await this.execHelper<{ engine?: EngineName }>('choose_engine' as HelperOp, {
      workspaceRoot: wsRoot,
      rootRel,
      setting
    })
    return res.engine || 'pdflatex'
  }

  private encodeOverlays(
    workspaceRoot: string,
    overlays: Map<string, string>,
    buildKey?: string,
    allowCached = false
  ): {
    encoded: Array<{ rel: string; contentB64?: string; sha256?: string; cached?: boolean }>
    nextShas: Map<string, string>
  } {
    const encoded: Array<{ rel: string; contentB64?: string; sha256?: string; cached?: boolean }> = []
    const nextShas = new Map<string, string>()
    if (!overlays) return { encoded, nextShas }
    const cachedShas = allowCached && buildKey && !this.deps.runHelper ? this.syncedOverlayShas.get(buildKey) : undefined
    for (const [file, text] of overlays) {
      const cleanFile = posix.normalize(String(file).replace(/\\/g, '/'))
      const rel = posix.relative(workspaceRoot, cleanFile)
      if (!rel || rel.startsWith('..') || posix.isAbsolute(rel)) continue
      const buf = Buffer.from(String(text), 'utf8')
      const sha256 = sha256Hex(buf)
      nextShas.set(rel, sha256)
      if (cachedShas && cachedShas.get(rel) === sha256) {
        encoded.push({ rel, sha256, cached: true })
      } else {
        encoded.push({ rel, contentB64: buf.toString('base64') })
      }
    }
    return { encoded, nextShas }
  }

  private cachePdfBytes(buildCacheKey: string, bytes: Buffer, sha256: string): void {
    this.lastPdfCache.delete(buildCacheKey)
    this.lastPdfCache.set(buildCacheKey, buildPdfChunkIndex(bytes, sha256))
    while (this.lastPdfCache.size > 8) {
      const oldest = this.lastPdfCache.keys().next().value
      if (oldest === undefined) break
      this.lastPdfCache.delete(oldest)
    }
  }

  private async processCompileResponse(
    res: Record<string, unknown>,
    {
      ctx,
      engine,
      shellEscape,
      knownPdfSha256,
      buildCacheKey
    }: {
      ctx: TransportContext
      engine: EngineName
      shellEscape: boolean
      knownPdfSha256?: string | null
      buildCacheKey?: string
    }
  ): Promise<CompileDocumentResult & { remotePaths: RemotePathOpts; deltaMismatch?: boolean }> {
    const mapOpts: RemotePathOpts = {
      rootDir: ctx.rootDir,
      overlayDir: res.overlayDir as string | undefined,
      workDir: res.workDir as string | undefined,
      mainDir: res.mainDir as string | undefined,
      outDir: res.outDir as string | undefined
    }
    const logText = String(res.logText ?? '')
    const issues: Issue[] = parseLog(logText).map((issue) => {
      if (!issue.file) return issue
      return { ...issue, file: remapPathToRootDir(issue.file, mapOpts) }
    })

    const steps = (res.steps as BuildStep[]) ?? []
    for (const step of steps) {
      if (step.missing) continue
      if ((step.tool === 'bibtex' || step.tool === 'biber') && step.code !== 0) {
        const detail = (step.output ?? '')
          .split('\n')
          .filter((line) => /error|ERROR|I couldn't|I found no/.test(line))
          .slice(0, 5)
          .join(' ')
        issues.unshift({
          severity: 'warning',
          file: null,
          line: null,
          message: `${step.tool} failed${detail ? `: ${detail}` : '.'}`
        })
      }
    }
    if (res.toolError && !res.missingEngine) {
      issues.unshift({ severity: 'error', file: null, line: null, message: String(res.toolError) })
    }

    const requirements = await findRequirements({
      log: logText,
      steps,
      missingEngine: (res.missingEngine as string | null) ?? null,
      tools: (res.tools as Record<string, string | null>) ?? {},
      tex: (res.tex as TexDistributionInfo) ?? { kind: 'none' },
      engine,
      shellEscape,
      system: remoteSystemInfo(res.platform as string | undefined)
    })
    for (const requirement of [...requirements].reverse()) {
      const how = requirement.install[0] ? ` To install: ${requirement.install[0]}` : ''
      issues.unshift({
        severity: 'error',
        file: null,
        line: null,
        message: `${requirement.title}.${how}`,
        requirement: requirement.key
      })
    }

    const errorCount = issues.filter((issue) => issue.severity === 'error').length
    const expectedSha = typeof res.pdfSha256 === 'string' ? res.pdfSha256 : null
    let pdfBytes: Buffer | null = null
    let deltaMismatch = false
    if (res.pdfDelta && typeof res.pdfDelta === 'object' && buildCacheKey) {
      const cached = this.lastPdfCache.get(buildCacheKey)
      if (cached) {
        pdfBytes = reconstructPdfDelta(res.pdfDelta as PdfDeltaPayload, cached.chunks, expectedSha)
      }
      if (!pdfBytes) deltaMismatch = true
    } else if (typeof res.pdfZlibB64 === 'string' && res.pdfZlibB64.length > 0) {
      try {
        const inflated = inflateSync(Buffer.from(res.pdfZlibB64, 'base64'), {
          maxOutputLength: MAX_PDF_INFLATE_BYTES
        })
        if (!expectedSha || sha256Hex(inflated) === expectedSha) {
          pdfBytes = inflated
        } else {
          deltaMismatch = true
        }
      } catch {
        deltaMismatch = true
      }
    } else if (res.pdfB64) {
      pdfBytes = Buffer.from(String(res.pdfB64), 'base64')
    }
    const synctexGzBytes = res.synctexGzB64 ? Buffer.from(String(res.synctexGzB64), 'base64') : null
    const pdfSha256 = expectedSha ?? (pdfBytes ? sha256Hex(pdfBytes) : null)
    if (pdfBytes && pdfBytes.length > 0 && pdfSha256 && buildCacheKey) {
      this.cachePdfBytes(buildCacheKey, pdfBytes, pdfSha256)
    }
    const pdfUnchanged = Boolean(
      res.pdfUnchanged && knownPdfSha256 && pdfSha256 && pdfSha256 === knownPdfSha256
    )
    let produced = Boolean(res.produced && (pdfUnchanged || (pdfBytes && pdfBytes.length > 0)))
    if (errorCount > 0 && res.newlyProduced === false) {
      produced = false
    }

    return {
      ok: produced && errorCount === 0,
      produced,
      pdfBytes,
      pdfSha256,
      pdfUnchanged,
      ...(typeof res.buildHash === 'string' ? { buildHash: res.buildHash } : {}),
      pdfSize: (res.pdfSize as number) ?? pdfBytes?.length ?? 0,
      pdfMtime: (res.pdfMtime as number) ?? 0,
      synctexGzBytes,
      inputsDigest: (res.inputsDigest as string | null) ?? null,
      logText,
      issues,
      requirements,
      steps,
      engine,
      usedLatexmk: Boolean(res.usedLatexmk),
      usedPreamble: Boolean(res.usedPreamble),
      draftMode: Boolean(res.draftMode),
      durationMs: (res.durationMs as number) ?? 0,
      logTail: (res.logTail as string) ?? logText.slice(-12 * 1024),
      remotePaths: mapOpts,
      ...(deltaMismatch ? { deltaMismatch: true } : {})
    }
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
    knownPdfSha256 = null,
    hostKey,
    overlays = new Map<string, string>(),
    virtualOverlays,
    outSetting = '',
    signal
  }: CompileDocumentParams & { virtualOverlays?: Map<string, string> }): Promise<CompileDocumentResult> {
    const started = Date.now()
    const workspace = ctx.workspace ?? this.workspace
    const workspaceRoot = this.workspaceRoot(workspace)
    const mainTexRel = posix.relative(workspaceRoot, posix.normalize(ctx.root))
    if (!mainTexRel || mainTexRel.startsWith('..') || posix.isAbsolute(mainTexRel)) {
      throw new Error('Main .tex file must reside inside the remote workspace.')
    }
    const mergedOverlays = mergePosixOverlays(overlays, virtualOverlays)
    const effHostKey = hostKey ?? workspace?.hostId ?? 'ssh'
    const buildCacheKey = `${effHostKey}\0${workspaceRoot}\0${mainTexRel}`
    const runCompileExec = async (allowCached: boolean, allowDelta = true) => {
      const { encoded, nextShas } = this.encodeOverlays(workspaceRoot, mergedOverlays, buildCacheKey, allowCached)
      const cachedPdf = allowDelta ? this.lastPdfCache.get(buildCacheKey) : undefined
      const knownPdfChunks =
        cachedPdf && (!knownPdfSha256 || cachedPdf.sha256 === knownPdfSha256) ? cachedPdf.chunkIds : undefined
      const payload = {
        workspaceRoot,
        mainTexRel,
        hostKey: effHostKey,
        engine,
        extraTexBinDir: this.extraTexBinDir,
        useLatexmk,
        ...(fastPass ? { fastPass: true } : {}),
        ...(draftMode ? { draftMode: true } : {}),
        shellEscape,
        trustProjectLatexmkrc,
        precompilePreamble,
        forceRebuild,
        ...(knownPdfSha256 ? { knownPdfSha256 } : {}),
        ...(knownPdfChunks && knownPdfChunks.length > 0 ? { knownPdfChunks } : {}),
        outDirRel: outSetting || '',
        overlays: encoded
      }
      const res = await this.execHelper<Record<string, unknown>>('compile', payload, {
        signal,
        timeoutMs: 240_000,
        workspace: ctx.workspace
      })
      return { payload, res, nextShas }
    }

    let compileAttempt: {
      payload: Record<string, unknown>
      res: Record<string, unknown>
      nextShas: Map<string, string>
    }
    try {
      compileAttempt = await runCompileExec(true, true)
    } catch (err) {
      if (err instanceof Error && /overlay_cache_miss/.test(err.message)) {
        this.syncedOverlayShas.delete(buildCacheKey)
        compileAttempt = await runCompileExec(false, true)
      } else {
        throw err
      }
    }
    this.syncedOverlayShas.set(buildCacheKey, compileAttempt.nextShas)
    let { payload, res } = compileAttempt
    let processed = await this.processCompileResponse(res, {
      ctx,
      engine,
      shellEscape,
      knownPdfSha256,
      buildCacheKey
    })
    if (processed.deltaMismatch) {
      this.lastPdfCache.delete(buildCacheKey)
      const fallbackAttempt = await runCompileExec(true, false)
      payload = fallbackAttempt.payload
      res = fallbackAttempt.res
      processed = await this.processCompileResponse(res, {
        ctx,
        engine,
        shellEscape,
        knownPdfSha256,
        buildCacheKey
      })
    }

    if (precompilePreamble && res.usedPreamble && res.preambleFresh && !res.preambleFallbackEvaluated) {
      const errors = processed.issues.filter((issue) => issue.severity === 'error').length
      if (errors > 0) {
        const { encoded: fullOverlays } = this.encodeOverlays(workspaceRoot, mergedOverlays, buildCacheKey, false)
        const plainRes = await this.execHelper<Record<string, unknown>>(
          'compile',
          {
            ...payload,
            overlays: fullOverlays,
            disablePreamble: true,
            ...(res.pdfBaseline && typeof res.pdfBaseline === 'object' ? { pdfBaseline: res.pdfBaseline } : {})
          },
          { signal, timeoutMs: 240_000, workspace: ctx.workspace }
        )
        const plainProcessed = await this.processCompileResponse(plainRes, {
          ctx,
          engine,
          shellEscape,
          knownPdfSha256,
          buildCacheKey
        })
        const plainErrors = plainProcessed.issues.filter((issue) => issue.severity === 'error').length
        if (plainErrors < errors) {
          if (typeof res.preambleKey === 'string' && typeof res.outDir === 'string') {
            await this.execHelper(
              'invalidate_preamble',
              {
                workspaceRoot: ctx.workspace ? this.workspaceRoot(ctx.workspace) : ctx.projectDir,
                outDir: res.outDir,
                key: res.preambleKey
              },
              { signal, workspace: ctx.workspace }
            ).catch(() => null)
          }
          return { ...plainProcessed, durationMs: Date.now() - started }
        }
      }
    }

    return { ...processed, durationMs: processed.durationMs || Date.now() - started }
  }

  async uploadPdf(workspace: WorkspaceEntry, remoteRelPath: string, pdfBytes: Buffer, signal?: AbortSignal) {
    const workspaceRoot = this.workspaceRoot(workspace ?? this.workspace)
    const rel = String(remoteRelPath).replace(/\\/g, '/').replace(/^\/+/, '')
    const res = await this.execHelper<{ size?: number }>(
      'upload_pdf',
      {
        workspaceRoot,
        rel,
        contentB64: Buffer.from(pdfBytes).toString('base64')
      },
      { signal, workspace: workspace ?? this.workspace }
    )
    return { size: res.size ?? pdfBytes.length }
  }

  async scanProject(build: {
    root: string
    rootDir: string
    outDir: string
    outSetting?: string
    workspace?: WorkspaceEntry | null
    overlays: Map<string, string>
    virtualOverlays?: Map<string, string>
  }): Promise<ProjectData> {
    const workspace = build.workspace ?? this.workspace
    const workspaceRoot = workspace ? this.workspaceRoot(workspace) : build.rootDir
    const mainTexRel = posix.relative(workspaceRoot, posix.normalize(build.root))
    const mergedOverlays = mergePosixOverlays(build.overlays, build.virtualOverlays)
    const effHostKey = workspace?.hostId ?? 'ssh'
    const buildCacheKey = `${effHostKey}\0${workspaceRoot}\0${mainTexRel}`

    const runScan = async (allowCached: boolean) => {
      const { encoded } = this.encodeOverlays(workspaceRoot, mergedOverlays, buildCacheKey, allowCached)
      return this.execHelper<{ project: ProjectData }>(
        'scan_project',
        {
          workspaceRoot,
          mainTexRel,
          hostKey: effHostKey,
          outDirRel: build.outSetting || '',
          overlays: encoded
        },
        { workspace }
      )
    }

    try {
      const res = await runScan(true)
      return res.project
    } catch (err) {
      if (err instanceof Error && /overlay_cache_miss/.test(err.message)) {
        this.syncedOverlayShas.delete(buildCacheKey)
        const res = await runScan(false)
        return res.project
      }
      throw err
    }
  }

  private loadSynctexFromBuild(build: SshBuildSynctexState): ParsedSynctex | null {
    const gz = build.synctexGzBytes ?? build.result?.synctexGzBytes
    if (!gz || gz.length === 0) return null
    if (build._synctexParsed && build._synctexParsed.buf === gz) return build._synctexParsed.data
    const text = gunzipSync(gz, { maxOutputLength: MAX_SYNCTEX_GUNZIP_BYTES }).toString('utf8')
    const data = parseSynctex(text)
    const mapOpts = build.remotePaths ??
      build.result?.remotePaths ?? {
        rootDir: build.rootDir,
        overlayDir: build.overlayDir,
        workDir: null,
        mainDir: build.rootDir,
        outDir: build.outDir
      }
    data.files = new Map([...data.inputs].map(([tag, input]) => [tag, remapSynctexInput(input, mapOpts)]))
    build._synctexParsed = { buf: gz, data }
    return data
  }

  async synctexForward(build: SshBuildSynctexState, file: string, line: number): Promise<ForwardHit | null> {
    const data = this.loadSynctexFromBuild(build)
    if (!data) return null
    return forwardOnParsed(data, file, line, true)
  }

  async synctexForwardBatch(
    build: SshBuildSynctexState,
    targets: ReadonlyArray<{ file?: string; line: number }>,
    defaultFile?: string
  ): Promise<Array<ForwardHit | null>> {
    if (targets.length === 0) return []
    const data = this.loadSynctexFromBuild(build)
    return syncForwardBatchOnParsed(data, build.rootDir, targets, {
      defaultFile: defaultFile ?? build.root,
      posix: true
    })
  }

  async synctexInverse(build: SshBuildSynctexState, page: number, x: number, y: number): Promise<InverseHit | null> {
    const data = this.loadSynctexFromBuild(build)
    return inverseOnParsed(data, page, x, y)
  }

  dispose() {
    if (this.disposed) return
    this.disposed = true
    for (const ac of this.activeAbortControllers) {
      try {
        ac.abort()
      } catch {
        // Ignore
      }
    }
    this.activeAbortControllers.clear()
    disposeSshTracker(this.processTracker)
  }
}
