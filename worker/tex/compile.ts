// SPDX-License-Identifier: MIT
// Portions derived from shakedm100/orca-latex-preview (MIT, © 2026 Shaked M.); modified for Lumen TeX.
import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { mkdir, readdir, readFile, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { promisify } from 'node:util'
import type { Issue, Requirement } from '../../src/protocol'
import type { BuildStep } from '../transport/index'
import { latexmkRcArgs } from './latexmkrc'
import { needsRerun, parseLog } from './logparse'
import { isInside, relativeSegments } from './paths'
import {
  buildLatexmkEngineArg,
  runProcessWithGroupKill,
  safeTexInputArg,
  type PreambleCache,
  type PreparedFormat
} from './preamble'
import { findRequirements } from './requirements'
import type { TexDistributionInfo } from './tools'

const STEP_TIMEOUT_MS = 180_000
const MAX_ENGINE_RUNS = 4
const MAX_AUX_DEPTH = 16
const MAX_AUX_FILES = 256
const LOG_TAIL_BYTES = 12 * 1024

async function readIfExists(file: string): Promise<string> {
  try {
    return await readFile(file, 'utf8')
  } catch {
    return ''
  }
}

async function exists(file: string): Promise<boolean> {
  try {
    await stat(file)
    return true
  } catch {
    return false
  }
}

const execFileAsync = promisify(execFile)
const MAX_BIB_HASH_BYTES = 32 * 1024 * 1024

export interface CompileOptions {
  root: string
  engine: 'pdflatex' | 'xelatex' | 'lualatex'
  tools: Record<string, string | null>
  tex: TexDistributionInfo
  searchDirs: string[]
  useLatexmk: boolean
  fastPass?: boolean
  draftMode?: boolean
  outDir: string
  projectDir?: string
  overlayDir?: string
  overlayBaseDir?: string
  workDir?: string
  workBaseDir?: string
  overlayFiles?: string[]
  shellEscape: boolean
  trustProjectLatexmkrc?: boolean
  forceRebuild?: boolean
  knownPdfSha256?: string | null
  preambleCache?: PreambleCache | null
  signal?: AbortSignal
}

export interface LocalCompileOutput {
  ok: boolean
  produced: boolean
  pdfUnchanged?: boolean
  pdfPath: string | null
  pdfBytes?: Buffer | null
  pdfSha256?: string | null
  pdfSize: number
  pdfMtime: number
  issues: Issue[]
  requirements: Requirement[]
  steps: BuildStep[]
  engine: string
  usedLatexmk: boolean
  usedPreamble: boolean
  durationMs: number
  logText: string
  logTail: string
}

export function buildLatexmkArgs({
  engine,
  engineCommand,
  dir,
  outDir,
  file,
  shellEscape,
  trustProjectLatexmkrc = false,
  format = null,
  forceRebuild = false,
  commonArgs = [],
  platform = process.platform
}: {
  engine: 'pdflatex' | 'xelatex' | 'lualatex'
  engineCommand: string
  dir: string
  outDir: string
  file: string
  shellEscape: boolean
  trustProjectLatexmkrc?: boolean
  format?: { name: string } | null
  forceRebuild?: boolean
  commonArgs?: string[]
  platform?: NodeJS.Platform
}): string[] {
  const flag = { pdflatex: '-pdf', xelatex: '-pdfxe', lualatex: '-pdflua' }[engine]
  const rc = latexmkRcArgs({ dir, trustProjectRc: trustProjectLatexmkrc })
  const args = [
    ...rc,
    flag,
    '-bibtex',
    '-f',
    ...(forceRebuild ? ['-g'] : []),
    ...commonArgs.filter((arg) => !arg.startsWith('-output-directory'))
  ]
  // With shell escape off, our engine command must replace a latexmkrc's, which could turn it back on.
  if (format || (!shellEscape && !trustProjectLatexmkrc)) {
    args.push(buildLatexmkEngineArg(engine, engineCommand, format?.name ?? null, shellEscape, platform))
  }
  if (outDir !== dir) args.push(`-outdir=${outDir}`)
  args.push(safeTexInputArg(file))
  return args
}

type KpseResolveResult =
  | { status: 'found'; path: string }
  | { status: 'not_found' }
  | { status: 'error' }

async function resolveViaKpsewhich(
  kpsewhich: string | null | undefined,
  format: 'bib' | 'bst' | 'tex' | null,
  cleanRel: string,
  cwd: string,
  env: NodeJS.ProcessEnv
): Promise<KpseResolveResult> {
  if (!kpsewhich) return { status: 'error' }
  const args = format ? [`-format=${format}`, '--', cleanRel] : ['--', cleanRel]
  try {
    const { stdout } = await execFileAsync(kpsewhich, args, {
      cwd,
      env,
      timeout: 5000,
      maxBuffer: 256 * 1024
    })
    const resolved = stdout.trim().split(/\r?\n/)[0]?.trim()
    if (!resolved) return { status: 'error' }
    if (path.basename(resolved) !== path.basename(cleanRel)) return { status: 'error' }
    const st = await stat(resolved).catch(() => null)
    if (!st || !st.isFile() || st.size > MAX_BIB_HASH_BYTES) return { status: 'error' }
    return { status: 'found', path: resolved }
  } catch (err) {
    const e = err as { code?: number | string; killed?: boolean; stdout?: string }
    if (e && e.code === 1 && !e.killed && !(e.stdout ?? '').trim()) {
      return { status: 'not_found' }
    }
    return { status: 'error' }
  }
}

async function hashSearchFile(
  name: string,
  searchRoots: string[],
  opts: {
    required: boolean
    useKpsewhich?: boolean
    kpsewhich?: string | null
    kpseFormat?: 'bib' | 'bst' | 'tex' | null
    cwd?: string
    env?: NodeJS.ProcessEnv
  }
): Promise<{ cleanRel: string; digest: string } | null> {
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(name)) return null
  const segs = relativeSegments(name)
  if (!segs || segs.length === 0) return null
  const cleanRel = segs.join('/')
  for (const root of searchRoots) {
    const rootResolved = path.resolve(root)
    const abs = path.resolve(rootResolved, cleanRel)
    if (!isInside(rootResolved, abs)) continue
    const st = await stat(abs).catch(() => null)
    if (!st || !st.isFile()) continue
    if (st.size > MAX_BIB_HASH_BYTES) return null
    const buf = await readFile(abs).catch(() => null)
    if (!buf) return null
    return { cleanRel, digest: createHash('sha256').update(buf).digest('hex') }
  }
  if (opts.useKpsewhich) {
    if (!opts.kpsewhich || !opts.cwd || !opts.env) return null
    const res = await resolveViaKpsewhich(opts.kpsewhich, opts.kpseFormat ?? null, cleanRel, opts.cwd, opts.env)
    if (res.status === 'found') {
      const buf = await readFile(res.path).catch(() => null)
      if (!buf) return null
      return { cleanRel, digest: `kpse:${createHash('sha256').update(buf).digest('hex')}` }
    }
    if (res.status === 'error') return null
    if (opts.required) return null
    return { cleanRel, digest: 'absent' }
  }
  if (opts.required) return null
  return { cleanRel, digest: 'absent' }
}

async function listOverlayFiles(overlayDir?: string): Promise<string[]> {
  if (!overlayDir) return []
  const out: string[] = []
  async function walk(dir: string, prefix: string): Promise<void> {
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => [])
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        await walk(full, rel)
      } else if (entry.isFile()) {
        out.push(rel)
      }
    }
  }
  await walk(overlayDir, '')
  return out.sort()
}

async function hashOptionalAbsFile(filePath: string, requireReadableIfSet = false): Promise<string | null> {
  const st = await stat(filePath).catch((err: NodeJS.ErrnoException) => (err?.code === 'ENOENT' ? 'enoent' : null))
  if (st === 'enoent') return requireReadableIfSet ? null : 'absent'
  if (!st || !st.isFile() || st.size > MAX_BIB_HASH_BYTES) return null
  const buf = await readFile(filePath).catch(() => null)
  if (!buf) return null
  return createHash('sha256').update(buf).digest('hex')
}

async function findBibtexAuxTargets(outDir: string, base: string, logText: string): Promise<string[]> {
  const outDirResolved = path.resolve(outDir)
  const outDirReal = await realpath(outDirResolved).catch(() => outDirResolved)
  const visited = new Set<string>()
  const queue: Array<{ rel: string; depth: number }> = [{ rel: `${base}.aux`, depth: 0 }]
  let mainHasDirectBibdata = false
  const childrenWithBibdata: string[] = []

  while (queue.length > 0) {
    const { rel, depth } = queue.shift()!
    if (depth > MAX_AUX_DEPTH) break
    const segs = relativeSegments(rel)
    if (!segs || segs.length === 0) continue
    const cleanRel = segs.join('/')
    if (visited.has(cleanRel)) continue
    if (visited.size >= MAX_AUX_FILES) break
    visited.add(cleanRel)
    const abs = path.resolve(outDirResolved, cleanRel)
    if (!isInside(outDirResolved, abs)) continue
    const absReal = await realpath(abs).catch(() => null)
    if (!absReal || !isInside(outDirReal, absReal)) continue
    const text = await readFile(absReal, 'utf8').catch(() => null)
    if (text === null) continue
    const hasBibdata = /\\bibdata\{/.test(text)
    if (cleanRel === `${base}.aux`) {
      mainHasDirectBibdata = hasBibdata
    } else if (hasBibdata) {
      childrenWithBibdata.push(cleanRel.replace(/\.aux$/i, ''))
    }
    for (const m of text.matchAll(/\\@input\{([^}]+)\}/g)) {
      const childRel = m[1].trim()
      if (childRel) queue.push({ rel: childRel, depth: depth + 1 })
    }
  }

  const targets: string[] = []
  const isChapterbib = !mainHasDirectBibdata && (/\bchapterbib\b/i.test(logText) || childrenWithBibdata.length > 1)
  if (isChapterbib) {
    targets.push(...childrenWithBibdata)
  } else if (mainHasDirectBibdata || childrenWithBibdata.length > 0) {
    targets.push(base)
  }

  // Scan top-level outDir for unvisited bibunits secondary .aux files (bu1.aux, bu2.aux, ...)
  const topEntries = await readdir(outDirReal, { withFileTypes: true }).catch(() => [])
  topEntries.sort((a, b) => a.name.localeCompare(b.name))
  for (const entry of topEntries) {
    if (entry.isSymbolicLink() || !entry.isFile()) continue
    if (!/^bu\d+\.aux$/i.test(entry.name) || visited.has(entry.name)) continue
    const full = path.join(outDirReal, entry.name)
    const text = await readFile(full, 'utf8').catch(() => null)
    if (text && /\\bibdata\{/.test(text)) {
      targets.push(entry.name.replace(/\.aux$/i, ''))
    }
  }

  return [...new Set(targets)]
}

async function computeBibFingerprint({
  bibTool,
  bibToolCmd,
  kpsewhichCmd,
  env,
  dir,
  outDir,
  overlayDir,
  workDir,
  base
}: {
  bibTool: 'bibtex' | 'biber'
  bibToolCmd: string | null
  kpsewhichCmd?: string | null
  env: NodeJS.ProcessEnv
  dir: string
  outDir: string
  overlayDir?: string
  workDir?: string
  base: string
}): Promise<string | null> {
  if (!bibToolCmd) return null
  const toolStat = await stat(bibToolCmd).catch(() => null)
  if (!toolStat || !toolStat.isFile()) return null

  const hash = createHash('sha256')
    .update(bibTool)
    .update('\0')
    .update(bibToolCmd)
    .update('\0')
    .update(`${toolStat.size}:${toolStat.mtimeMs}`)
    .update('\0')
    .update(env.BIBINPUTS ?? '')
    .update('\0')
    .update(env.BSTINPUTS ?? '')
    .update('\0')
    .update(env.TEXINPUTS ?? '')
    .update('\0')
  const bibNames = new Set<string>()
  const requiredStyleNames = new Set<string>()
  const optionalStyleNames = new Set<string>()

  if (bibTool === 'biber') {
    const bcfBuf = await readFile(path.join(outDir, `${base}.bcf`)).catch(() => null)
    if (!bcfBuf || bcfBuf.length === 0) return null
    hash.update(bcfBuf).update('\0')
    const bcfText = bcfBuf.toString('utf8')
    if (/<bcf:datasource\b[^>]*type\s*=\s*["'](?!file["'])[^"']*["']/i.test(bcfText)) {
      return null
    }
    for (const m of bcfText.matchAll(/<bcf:datasource\b[^>]*type\s*=\s*["']file["'][^>]*>([^<]+)<\/bcf:datasource>/gi)) {
      const name = m[1].trim()
      if (name) bibNames.add(name)
    }
    if (bibNames.size === 0) return null
    for (const m of bcfText.matchAll(/<bcf:bibstyle\b[^>]*>([^<]+)<\/bcf:bibstyle>/gi)) {
      const style = m[1].trim()
      if (style) {
        requiredStyleNames.add(style.endsWith('.bbx') ? style : `${style}.bbx`)
        optionalStyleNames.add(style.endsWith('.dbx') ? style : `${style}.dbx`)
      }
    }
    for (const m of bcfText.matchAll(/<bcf:citestyle\b[^>]*>([^<]+)<\/bcf:citestyle>/gi)) {
      const style = m[1].trim()
      if (style) {
        requiredStyleNames.add(style.endsWith('.cbx') ? style : `${style}.cbx`)
        optionalStyleNames.add(style.endsWith('.dbx') ? style : `${style}.dbx`)
      }
    }
    for (const m of bcfText.matchAll(/<bcf:key>\s*(bibstyle|citestyle|datamodel)\s*<\/bcf:key>\s*<bcf:value>\s*([^<]+?)\s*<\/bcf:value>/gi)) {
      const kind = m[1].toLowerCase()
      const style = m[2].trim()
      if (style) {
        if (kind === 'datamodel') {
          requiredStyleNames.add(style.endsWith('.dbx') ? style : `${style}.dbx`)
        } else {
          requiredStyleNames.add(
            kind === 'bibstyle'
              ? style.endsWith('.bbx')
                ? style
                : `${style}.bbx`
              : style.endsWith('.cbx')
                ? style
                : `${style}.cbx`
          )
          optionalStyleNames.add(style.endsWith('.dbx') ? style : `${style}.dbx`)
        }
      }
    }
    optionalStyleNames.add('biblatex.cfg')

    // Effective Biber config inputs: working directory (outDir), search roots,
    // BIBER_CONFIG_FILE, user/platform locations (Linux/macOS/Windows), and kpsewhich fallback.
    const envCfg = (env.BIBER_CONFIG_FILE ?? '').trim()
    hash.update(`biber_cfg_env:${envCfg}\0`)
    if (envCfg) {
      const resolvedEnvCfg = path.isAbsolute(envCfg) ? envCfg : path.resolve(outDir, envCfg)
      const cfgDigest = await hashOptionalAbsFile(resolvedEnvCfg, true)
      if (!cfgDigest) return null
      hash.update(`biber_cfg_env_bytes:${cfgDigest}\0`)
    }
    const homeDir = env.HOME || os.homedir()
    const xdgDir = (env.XDG_CONFIG_HOME || '').trim() || (homeDir ? path.join(homeDir, '.config') : '')
    const appDataDir = (env.APPDATA || '').trim()
    const userProfileDir = (env.USERPROFILE || '').trim()
    const biberCfgRoots = [outDir, workDir, overlayDir, dir].filter((x): x is string => Boolean(x))
    const biberCfgCandidates = [
      ...biberCfgRoots.flatMap((root) => [path.join(root, 'biber.conf'), path.join(root, '.biber.conf')]),
      ...(homeDir
        ? [
            path.join(homeDir, '.biber.conf'),
            path.join(homeDir, 'biber.conf'),
            path.join(homeDir, 'Library', 'biber', 'biber.conf'),
            path.join(homeDir, '.config', 'biber', 'biber.conf')
          ]
        : []),
      ...(xdgDir ? [path.join(xdgDir, 'biber', 'biber.conf')] : []),
      ...(appDataDir ? [path.join(appDataDir, 'biber.conf'), path.join(appDataDir, 'biber', 'biber.conf')] : []),
      ...(userProfileDir
        ? [path.join(userProfileDir, '.biber.conf'), path.join(userProfileDir, 'biber.conf')]
        : [])
    ]
    const seenCfgPaths = new Set<string>()
    for (const rawCfgPath of biberCfgCandidates) {
      const cfgPath = path.resolve(rawCfgPath)
      if (seenCfgPaths.has(cfgPath)) continue
      seenCfgPaths.add(cfgPath)
      const cfgDigest = await hashOptionalAbsFile(cfgPath, false)
      if (!cfgDigest) return null
      hash.update(`biber_cfg:${cfgPath}:${cfgDigest}\0`)
    }
    if (!kpsewhichCmd) return null
    const kpseBiberConf = await resolveViaKpsewhich(kpsewhichCmd, null, 'biber.conf', outDir, env)
    if (kpseBiberConf.status === 'error') return null
    if (kpseBiberConf.status === 'found') {
      const buf = await readFile(kpseBiberConf.path).catch(() => null)
      if (!buf) return null
      hash.update(`biber_cfg_kpse:${kpseBiberConf.path}:${createHash('sha256').update(buf).digest('hex')}\0`)
    } else {
      hash.update('biber_cfg_kpse:absent\0')
    }
  } else {
    const outDirResolved = path.resolve(outDir)
    const outDirReal = await realpath(outDirResolved).catch(() => outDirResolved)
    const visitedAux = new Set<string>()
    const queue: Array<{ rel: string; depth: number }> = [{ rel: `${base}.aux`, depth: 0 }]

    while (queue.length > 0) {
      const { rel, depth } = queue.shift()!
      if (depth > MAX_AUX_DEPTH) return null
      const segs = relativeSegments(rel)
      if (!segs || segs.length === 0) return null
      const cleanRel = segs.join('/')
      if (visitedAux.has(cleanRel)) continue
      if (visitedAux.size >= MAX_AUX_FILES) return null
      visitedAux.add(cleanRel)

      const abs = path.resolve(outDirResolved, cleanRel)
      if (!isInside(outDirResolved, abs)) return null
      const absReal = await realpath(abs).catch(() => null)
      if (!absReal || !isInside(outDirReal, absReal)) return null

      const text = await readFile(absReal, 'utf8').catch(() => null)
      if (text === null) return null

      const relevantLines = text
        .split(/\r?\n/)
        .filter((ln) => /^\\(?:bibdata|citation|bibstyle)\{/.test(ln))
      hash.update(`${cleanRel}\0${relevantLines.join('\n')}\0`)

      for (const m of text.matchAll(/\\bibdata\{([^}]+)\}/g)) {
        for (const raw of m[1].split(',')) {
          const name = raw.trim()
          if (name) bibNames.add(name.endsWith('.bib') ? name : `${name}.bib`)
        }
      }
      for (const m of text.matchAll(/\\bibstyle\{([^}]+)\}/g)) {
        const name = m[1].trim()
        if (name) requiredStyleNames.add(name.endsWith('.bst') ? name : `${name}.bst`)
      }
      for (const m of text.matchAll(/\\@input\{([^}]+)\}/g)) {
        const childRel = m[1].trim()
        if (childRel) queue.push({ rel: childRel, depth: depth + 1 })
      }
    }
    if (bibNames.size === 0) return null
  }

  const searchRoots = [workDir, overlayDir, dir].filter((x): x is string => Boolean(x))
  for (const name of [...bibNames].sort()) {
    const entry = await hashSearchFile(name, searchRoots, {
      required: true,
      useKpsewhich: true,
      kpsewhich: kpsewhichCmd,
      kpseFormat: 'bib',
      cwd: dir,
      env
    })
    if (!entry) return null
    hash.update(`bib:${entry.cleanRel}:${entry.digest}\0`)
  }
  const requiredKpseFmt = bibTool === 'biber' ? 'tex' : 'bst'
  for (const name of [...requiredStyleNames].sort()) {
    const entry = await hashSearchFile(name, searchRoots, {
      required: true,
      useKpsewhich: true,
      kpsewhich: kpsewhichCmd,
      kpseFormat: requiredKpseFmt,
      cwd: dir,
      env
    })
    if (!entry) return null
    hash.update(`style:${entry.cleanRel}:${entry.digest}\0`)
  }
  for (const name of [...optionalStyleNames].sort()) {
    if (requiredStyleNames.has(name)) continue
    const entry = await hashSearchFile(name, searchRoots, {
      required: false,
      useKpsewhich: true,
      kpsewhich: kpsewhichCmd,
      kpseFormat: 'tex',
      cwd: dir,
      env
    })
    if (!entry) return null
    hash.update(`optstyle:${entry.cleanRel}:${entry.digest}\0`)
  }

  return hash.digest('hex')
}

interface PdfBaseline {
  beforeExists: boolean
  beforeMtimeNs: bigint
  beforeSha256: string | null
}

interface SafeTexEnvContext {
  aliasMap: Map<string, string>
  cleanupDirs: string[]
  warnings: string[]
}

const isKpathseaSafe = (dir: string): boolean =>
  !/[:;${}]/.test(process.platform === 'win32' ? dir.slice(2) : dir) && !dir.includes('\0')

async function prepareSafeTexInputs(options: CompileOptions, dir: string): Promise<SafeTexEnvContext> {
  const candidates = [options.workDir, options.overlayDir, options.outDir, dir].filter((entry): entry is string =>
    Boolean(entry)
  )
  const unsafe = [...new Set(candidates.filter((d) => !isKpathseaSafe(d)))]
  const aliasMap = new Map<string, string>()
  const cleanupDirs: string[] = []
  const warnings: string[] = []
  if (unsafe.length === 0) return { aliasMap, cleanupDirs, warnings }

  const key = createHash('sha256').update(options.root).digest('hex').slice(0, 12)
  const aliasParent =
    options.workDir && isKpathseaSafe(options.workDir)
      ? path.join(options.workDir, '.lumen-texinputs')
      : options.outDir && isKpathseaSafe(options.outDir)
        ? path.join(options.outDir, '.lumen-texinputs')
        : path.join(os.tmpdir(), `lumen-texinputs-${key}`)

  if (!isKpathseaSafe(aliasParent)) {
    for (const orig of unsafe) {
      warnings.push(`Path contains TeX-unsafe characters (:, ;, $, {, }): ${orig}`)
    }
    return { aliasMap, cleanupDirs, warnings }
  }

  try {
    await rm(aliasParent, { recursive: true, force: true }).catch(() => {})
    await mkdir(aliasParent, { recursive: true })
    cleanupDirs.push(aliasParent)
    let idx = 0
    for (const orig of unsafe) {
      const linkPath = path.join(aliasParent, `in-${idx++}`)
      try {
        await symlink(orig, linkPath, process.platform === 'win32' ? 'junction' : 'dir')
        aliasMap.set(orig, linkPath)
      } catch {
        warnings.push(`Could not symlink TeX-unsafe directory (${orig}) into build alias.`)
      }
    }
  } catch {
    for (const orig of unsafe) {
      warnings.push(`Could not create TeX-safe directory aliases for ${orig}.`)
    }
  }
  return { aliasMap, cleanupDirs, warnings }
}

async function snapshotPdfBaseline(pdfPath: string): Promise<PdfBaseline> {
  const beforeStat = await stat(pdfPath, { bigint: true }).catch(() => null)
  const beforeExists = Boolean(beforeStat?.isFile())
  const beforeMtimeNs = beforeExists ? beforeStat!.mtimeNs : 0n
  const beforeSha256 = beforeExists
    ? createHash('sha256')
        .update(await readFile(pdfPath).catch(() => Buffer.alloc(0)))
        .digest('hex')
    : null
  return { beforeExists, beforeMtimeNs, beforeSha256 }
}

export async function compileDocument(options: CompileOptions): Promise<LocalCompileOutput> {
  const started = Date.now()
  if (options.signal?.aborted) {
    return {
      ok: false,
      produced: false,
      pdfUnchanged: false,
      pdfPath: null,
      pdfBytes: null,
      pdfSha256: null,
      pdfSize: 0,
      pdfMtime: 0,
      issues: [],
      requirements: [],
      steps: [],
      engine: options.engine,
      usedLatexmk: false,
      usedPreamble: false,
      durationMs: Date.now() - started,
      logText: '',
      logTail: ''
    }
  }

  const dir = path.dirname(options.root)
  const base = path.basename(options.root).replace(/\.[^.]+$/, '')
  const pdfPath = path.join(options.outDir, `${base}.pdf`)
  const safeCtx = await prepareSafeTexInputs(options, dir)
  try {
    const baseline = await snapshotPdfBaseline(pdfPath)
    let format: PreparedFormat | null = null
    if (options.preambleCache) {
      const overlayRoot = options.overlayDir ? path.join(options.overlayDir, path.basename(options.root)) : null
      const text = (overlayRoot && (await readIfExists(overlayRoot))) || (await readIfExists(options.root))
      try {
        await mkdir(options.outDir, { recursive: true })
        format = await options.preambleCache.prepare({
          root: options.root,
          engine: options.engine,
          tools: options.tools,
          env: buildEnv(options, dir, safeCtx.aliasMap),
          dir,
          outDir: options.outDir,
          overlayDir: options.overlayDir,
          text,
          shellEscape: options.shellEscape,
          signal: options.signal
        })
      } catch {
        format = null
      }
    }
    const result = await compileOnce(options, format, baseline, safeCtx)
    if (format && format.entry.state === 'ready' && !options.signal?.aborted) {
      const errors = result.issues.filter((issue) => issue.severity === 'error').length
      if (errors === 0) options.preambleCache?.trust(format.entry)
      else {
        const plain = await compileOnce(options, null, baseline, safeCtx)
        const plainErrors = plain.issues.filter((issue) => issue.severity === 'error').length
        if (plainErrors < errors) {
          options.preambleCache?.reject(options.root)
          return { ...plain, durationMs: Date.now() - started }
        }
        options.preambleCache?.trust(format.entry)
        return { ...result, durationMs: Date.now() - started }
      }
    }
    return { ...result, durationMs: Date.now() - started }
  } finally {
    for (const d of safeCtx.cleanupDirs) {
      await rm(d, { recursive: true, force: true }).catch(() => {})
    }
  }
}

function mapTexSearchDirs(dirs: Array<string | undefined>, aliasMap: Map<string, string>): string[] {
  const mapped: string[] = []
  const seen = new Set<string>()
  for (const entry of dirs) {
    if (!entry) continue
    const resolved = aliasMap.get(entry) ?? entry
    if (!isKpathseaSafe(resolved)) continue
    if (seen.has(resolved)) continue
    seen.add(resolved)
    mapped.push(resolved)
  }
  mapped.push('')
  return mapped
}

function buildEnv(options: CompileOptions, dir: string, aliasMap: Map<string, string> = new Map()): NodeJS.ProcessEnv {
  const texInputs = mapTexSearchDirs([options.workDir, options.overlayDir, options.outDir, dir], aliasMap)
  const bibInputs = mapTexSearchDirs([options.workDir, options.overlayDir, dir], aliasMap)
  const texFormats = mapTexSearchDirs([options.outDir], aliasMap)
  return {
    ...process.env,
    PATH: [...options.searchDirs, process.env.PATH ?? ''].join(path.delimiter),
    max_print_line: '10000',
    error_line: '254',
    half_error_line: '238',
    TEXINPUTS: texInputs.join(path.delimiter),
    BIBINPUTS: bibInputs.join(path.delimiter),
    BSTINPUTS: bibInputs.join(path.delimiter),
    TEXFORMATS: texFormats.join(path.delimiter)
  }
}

interface CompileMetaRecord {
  key?: string
  cwdDir?: string
  workDir?: string
  workBaseDir?: string
  overlayDir?: string
  overlayBaseDir?: string
  stageBaseDir?: string
  overlays?: Record<string, string>
}

async function hashRelFile(baseDir: string | undefined, rel: string): Promise<string | null> {
  if (!baseDir) return null
  const abs = path.resolve(baseDir, rel)
  if (!isInside(path.resolve(baseDir), abs)) return null
  const buf = await readFile(abs).catch(() => null)
  if (!buf) return null
  return createHash('sha256').update(buf).digest('hex')
}

function rewritePathPrefix(rawPath: string, replacements: ReadonlyArray<[string, string]>, outDirResolved: string): string {
  const norm = path.resolve(rawPath)
  if (isInside(outDirResolved, norm)) return rawPath
  for (const [fromPrefix, toPrefix] of replacements) {
    if (norm === fromPrefix) return toPrefix
    if (norm.startsWith(fromPrefix + path.sep)) {
      return path.join(toPrefix, norm.slice(fromPrefix.length + 1))
    }
  }
  return rawPath
}

async function normalizeLatexmkStateFiles({
  outDir,
  base,
  prevMeta,
  cwdDir,
  workDir,
  workBaseDir,
  overlayDir,
  overlayBaseDir,
  stageBaseDir
}: {
  outDir: string
  base: string
  prevMeta: CompileMetaRecord | null
  cwdDir: string
  workDir?: string
  workBaseDir?: string
  overlayDir?: string
  overlayBaseDir?: string
  stageBaseDir: string
}): Promise<void> {
  if (!prevMeta?.cwdDir || prevMeta.cwdDir === cwdDir) return
  const outDirResolved = path.resolve(outDir)
  const rawPairs: Array<[string | undefined, string | undefined]> = [
    [prevMeta.workBaseDir, workBaseDir ?? prevMeta.stageBaseDir ?? stageBaseDir],
    [prevMeta.workDir, workDir ?? dirForMeta(prevMeta, stageBaseDir)],
    [prevMeta.overlayBaseDir, overlayBaseDir ?? prevMeta.stageBaseDir ?? stageBaseDir],
    [prevMeta.overlayDir, overlayDir ?? dirForMeta(prevMeta, stageBaseDir)],
    [prevMeta.cwdDir, cwdDir]
  ]
  const seenFrom = new Set<string>()
  const replacements: Array<[string, string]> = []
  for (const [rawFrom, rawTo] of rawPairs) {
    if (!rawFrom || !rawTo) continue
    const fromP = path.resolve(rawFrom)
    const toP = path.resolve(rawTo)
    if (fromP === toP || seenFrom.has(fromP)) continue
    seenFrom.add(fromP)
    replacements.push([fromP, toP])
  }
  if (replacements.length === 0) return
  replacements.sort((a, b) => b[0].length - a[0].length)

  const fdbPath = path.join(outDir, `${base}.fdb_latexmk`)
  const fdbText = await readFile(fdbPath, 'utf8').catch(() => null)
  if (fdbText !== null) {
    let changed = false
    const nextLines = fdbText.split(/\r?\n/).map((line) => {
      if (!line.includes('"')) return line
      return line.replace(/"([^"]+)"/g, (full, quoted: string) => {
        if (!path.isAbsolute(quoted)) return full
        const next = rewritePathPrefix(quoted, replacements, outDirResolved)
        if (next !== quoted) {
          changed = true
          return `"${next}"`
        }
        return full
      })
    })
    if (changed) {
      await writeFile(fdbPath, nextLines.join('\n')).catch(() => {})
    }
  }

  const flsPath = path.join(outDir, `${base}.fls`)
  const flsText = await readFile(flsPath, 'utf8').catch(() => null)
  if (flsText !== null) {
    let changed = false
    const nextLines = flsText.split(/\r?\n/).map((line) => {
      if (line.startsWith('PWD ')) {
        const next = rewritePathPrefix(line.slice(4), replacements, outDirResolved)
        if (next !== line.slice(4)) {
          changed = true
          return `PWD ${next}`
        }
      } else if (line.startsWith('INPUT ') || line.startsWith('OUTPUT ')) {
        const sp = line.indexOf(' ')
        const raw = line.slice(sp + 1)
        if (path.isAbsolute(raw)) {
          const next = rewritePathPrefix(raw, replacements, outDirResolved)
          if (next !== raw) {
            changed = true
            return `${line.slice(0, sp + 1)}${next}`
          }
        }
      }
      return line
    })
    if (changed) {
      await writeFile(flsPath, nextLines.join('\n')).catch(() => {})
    }
  }
}

function dirForMeta(prevMeta: CompileMetaRecord, fallbackStageBase: string): string {
  return prevMeta.stageBaseDir ?? fallbackStageBase
}

async function compileOnce(
  options: CompileOptions,
  format: PreparedFormat | null,
  baseline?: PdfBaseline,
  safeCtx?: SafeTexEnvContext
): Promise<LocalCompileOutput> {
  const started = Date.now()
  const dir = path.dirname(options.root)
  const cwdDir = options.workDir || dir
  const file = path.basename(options.root)
  const base = file.replace(/\.[^.]+$/, '')
  const outDir = options.outDir
  const pdfPath = path.join(outDir, `${base}.pdf`)
  const logPath = path.join(outDir, `${base}.log`)
  await mkdir(outDir, { recursive: true })

  const env = buildEnv(options, dir, safeCtx?.aliasMap)
  const common = ['-interaction=nonstopmode', '-file-line-error', '-synctex=1', '-recorder', options.shellEscape ? '-shell-escape' : '-no-shell-escape']
  if (outDir !== cwdDir) common.push(`-output-directory=${outDir}`)

  const { beforeExists, beforeMtimeNs, beforeSha256 } = baseline ?? (await snapshotPdfBaseline(pdfPath))
  const steps: BuildStep[] = []
  let toolError: string | null = null

  const baseHash = createHash('sha256').update(base).digest('hex').slice(0, 12)
  const engineCommand = options.tools[options.engine]
  const missingEngine = engineCommand ? null : options.engine
  const auxPathForFast = path.join(outDir, `${base}.aux`)
  const useFastDirect = Boolean(
    options.fastPass &&
      !options.forceRebuild &&
      !options.trustProjectLatexmkrc &&
      (await exists(auxPathForFast))
  )
  const latexmkBin = options.useLatexmk && !useFastDirect ? options.tools.latexmk : null
  if (missingEngine) {
    toolError = `${options.engine} is not installed.`
  } else if (latexmkBin) {
    const rc = latexmkRcArgs({ dir, trustProjectRc: Boolean(options.trustProjectLatexmkrc) })
    const metaPath = path.join(outDir, `.lumen-compile-meta-${baseHash}.json`)
    const overlayFiles =
      options.overlayFiles !== undefined
        ? [...new Set(options.overlayFiles)].sort()
        : await listOverlayFiles(options.overlayDir)
    const hasOverlayBase = Boolean(
      options.overlayBaseDir && options.projectDir && options.overlayBaseDir !== options.overlayDir
    )
    const ovReadBase = hasOverlayBase ? options.overlayBaseDir! : options.overlayDir
    const stageBaseDir = hasOverlayBase ? options.projectDir! : dir

    const metaKey = createHash('sha256')
      .update(
        JSON.stringify({
          engine: options.engine,
          engineCommand,
          latexmk: options.tools.latexmk,
          shellEscape: options.shellEscape,
          trustProjectLatexmkrc: Boolean(options.trustProjectLatexmkrc),
          draftMode: Boolean(options.draftMode),
          rc,
          formatName: format?.name ?? null
        })
      )
      .digest('hex')
    const prevMeta = await readFile(metaPath, 'utf8')
      .then((s) => JSON.parse(s) as CompileMetaRecord)
      .catch(() => null)

    const currOverlayEntries = await Promise.all(
      overlayFiles.map(async (rel) => [rel, (await hashRelFile(ovReadBase, rel)) ?? 'missing'] as const)
    )
    const currOverlays: Record<string, string> = {}
    for (const [rel, sha] of currOverlayEntries) currOverlays[rel] = sha

    let forceRebuild = Boolean(options.forceRebuild) || prevMeta?.key !== metaKey
    if (!forceRebuild) {
      const prevOverlays = prevMeta?.overlays ?? {}
      // 1. Removed overlays: content-identical save (disk === prevOverlaySha) preserves incremental state;
      //    revert/discard or external disk edit (disk !== prevOverlaySha) MUST trigger rebuild (-g) even on older mtime.
      const removedRels = Object.keys(prevOverlays).filter((rel) => !(rel in currOverlays))
      if (removedRels.length > 0) {
        const diskHashes = await Promise.all(removedRels.map((rel) => hashRelFile(stageBaseDir, rel)))
        for (let i = 0; i < removedRels.length; i += 1) {
          if (diskHashes[i] !== prevOverlays[removedRels[i]]) {
            forceRebuild = true
            break
          }
        }
      }
      // 2. When workDir is NOT active (direct compileDocument with overlayDir only), added/modified overlays
      //    whose content differs from disk/previous must force -g so latexmk discovers the overlay file.
      if (!forceRebuild && !options.workDir && overlayFiles.length > 0) {
        for (const rel of overlayFiles) {
          if (rel in prevOverlays) {
            if (prevOverlays[rel] !== currOverlays[rel]) {
              forceRebuild = true
              break
            }
          } else {
            const diskSha = await hashRelFile(stageBaseDir, rel)
            if (diskSha !== currOverlays[rel]) {
              forceRebuild = true
              break
            }
          }
        }
      }
    }

    if (!forceRebuild) {
      await normalizeLatexmkStateFiles({
        outDir,
        base,
        prevMeta,
        cwdDir,
        workDir: options.workDir,
        workBaseDir: options.workBaseDir,
        overlayDir: options.overlayDir,
        overlayBaseDir: options.overlayBaseDir,
        stageBaseDir
      })
    }

    const args = buildLatexmkArgs({
      engine: options.engine,
      engineCommand: engineCommand!,
      dir,
      outDir,
      file,
      shellEscape: options.shellEscape,
      trustProjectLatexmkrc: Boolean(options.trustProjectLatexmkrc),
      format,
      forceRebuild,
      commonArgs: common
    })
    if (outDir === dir && outDir !== cwdDir && !args.some((a) => a.startsWith('-outdir='))) {
      args.splice(args.length - 1, 0, `-outdir=${outDir}`)
    }
    const result = await runProcessWithGroupKill(latexmkBin, args, {
      cwd: cwdDir,
      env,
      signal: options.signal,
      timeoutMs: STEP_TIMEOUT_MS,
      maxOutputBytes: 4 * LOG_TAIL_BYTES
    })
    steps.push({ tool: 'latexmk', code: result.code, timedOut: result.timedOut, output: result.output.slice(-4000) })
    if (!result.aborted && !result.timedOut && result.code === 0) {
      const nextMeta: CompileMetaRecord = {
        key: metaKey,
        cwdDir,
        ...(options.workDir ? { workDir: options.workDir } : {}),
        ...(options.workBaseDir ? { workBaseDir: options.workBaseDir } : {}),
        ...(options.overlayDir ? { overlayDir: options.overlayDir } : {}),
        ...(options.overlayBaseDir ? { overlayBaseDir: options.overlayBaseDir } : {}),
        stageBaseDir,
        overlays: currOverlays
      }
      await writeFile(metaPath, JSON.stringify(nextMeta)).catch(() => {})
    }
    if (result.code !== 0 && !(await exists(logPath))) toolError = result.output.trim().slice(-2000)
  } else {
    let runs = 0
    let bibDone = false
    let postBibAuxSha: string | null = null
    const auxPath = path.join(outDir, `${base}.aux`)
    const safeFile = safeTexInputArg(file)
    for (;;) {
      if (options.signal?.aborted) break
      const result = await runProcessWithGroupKill(
        engineCommand!,
        [...common, ...(format ? [`-fmt=${format.name}`] : []), '--', safeFile],
        {
          cwd: cwdDir,
          env,
          signal: options.signal,
          timeoutMs: STEP_TIMEOUT_MS,
          maxOutputBytes: 4 * LOG_TAIL_BYTES
        }
      )
      runs += 1
      steps.push({ tool: options.engine, code: result.code, timedOut: result.timedOut })
      if (result.aborted) break
      if (result.timedOut) {
        toolError = `${options.engine} took longer than ${STEP_TIMEOUT_MS / 1000} s and was stopped.`
        break
      }
      if (result.code === -1 && !(await exists(logPath))) {
        toolError = result.output.trim().slice(-2000)
        break
      }
      const log = await readIfExists(logPath)
      if (/^! Emergency stop|Fatal error occurred/m.test(log) && !(await exists(pdfPath))) break

      if (!bibDone) {
        bibDone = true
        const bcf = path.join(outDir, `${base}.bcf`)
        if (await exists(bcf)) {
          const bibTool = 'biber' as const
          const bibArgs = [`--input-directory=${cwdDir}`, `--output-directory=${outDir}`, '--', base]
          if (!options.tools[bibTool]) {
            steps.push({ tool: bibTool, code: -1, missing: true })
          } else {
            const bblExists = await exists(path.join(outDir, `${base}.bbl`))
            const bibMetaPath = path.join(outDir, `.lumen-bib-meta-${baseHash}.json`)
            const bibFingerprint = await computeBibFingerprint({
              bibTool,
              bibToolCmd: options.tools[bibTool] ?? null,
              kpsewhichCmd: options.tools.kpsewhich ?? null,
              env,
              dir,
              outDir,
              overlayDir: options.overlayDir,
              workDir: options.workDir,
              base
            })
            const prevBibMeta = bblExists
              ? await readFile(bibMetaPath, 'utf8')
                  .then((s) => JSON.parse(s) as { key?: string })
                  .catch(() => null)
              : null
            if (!bblExists || !bibFingerprint || prevBibMeta?.key !== bibFingerprint) {
              const bib = await runProcessWithGroupKill(options.tools[bibTool]!, bibArgs, {
                cwd: outDir,
                env,
                signal: options.signal,
                timeoutMs: STEP_TIMEOUT_MS,
                maxOutputBytes: 4 * LOG_TAIL_BYTES
              })
              steps.push({ tool: bibTool, code: bib.code, output: bib.output.slice(-2000) })
              if (bibFingerprint !== null && bib.code === 0 && !bib.aborted) {
                await writeFile(bibMetaPath, JSON.stringify({ key: bibFingerprint })).catch(() => {})
              }
              if (runs < MAX_ENGINE_RUNS && !bib.aborted) {
                const auxBuf = await readFile(auxPath).catch(() => null)
                postBibAuxSha = auxBuf ? createHash('sha256').update(auxBuf).digest('hex') : ''
                continue
              }
            }
          }
        } else {
          const bibTargets = await findBibtexAuxTargets(outDir, base, log)
          if (bibTargets.length > 0) {
            const bibTool = 'bibtex' as const
            if (!options.tools[bibTool]) {
              steps.push({ tool: bibTool, code: -1, missing: true })
            } else {
              let ranAnyBib = false
              let anyAborted = false
              for (const auxTarget of bibTargets) {
                const targetHash =
                  auxTarget === base ? baseHash : createHash('sha256').update(auxTarget).digest('hex').slice(0, 12)
                const bblExists = await exists(path.join(outDir, `${auxTarget}.bbl`))
                const bibMetaPath = path.join(outDir, `.lumen-bib-meta-${targetHash}.json`)
                const bibFingerprint = await computeBibFingerprint({
                  bibTool,
                  bibToolCmd: options.tools[bibTool] ?? null,
                  kpsewhichCmd: options.tools.kpsewhich ?? null,
                  env,
                  dir,
                  outDir,
                  overlayDir: options.overlayDir,
                  workDir: options.workDir,
                  base: auxTarget
                })
                const prevBibMeta = bblExists
                  ? await readFile(bibMetaPath, 'utf8')
                      .then((s) => JSON.parse(s) as { key?: string })
                      .catch(() => null)
                  : null
                if (!bblExists || !bibFingerprint || prevBibMeta?.key !== bibFingerprint) {
                  const bib = await runProcessWithGroupKill(options.tools[bibTool]!, [safeTexInputArg(auxTarget)], {
                    cwd: outDir,
                    env,
                    signal: options.signal,
                    timeoutMs: STEP_TIMEOUT_MS,
                    maxOutputBytes: 4 * LOG_TAIL_BYTES
                  })
                  steps.push({ tool: bibTool, code: bib.code, output: bib.output.slice(-2000) })
                  ranAnyBib = true
                  if (bib.aborted) {
                    anyAborted = true
                    break
                  }
                  if (bibFingerprint !== null && bib.code === 0) {
                    await writeFile(bibMetaPath, JSON.stringify({ key: bibFingerprint })).catch(() => {})
                  }
                }
              }
              if (ranAnyBib && runs < MAX_ENGINE_RUNS && !anyAborted) {
                const auxBuf = await readFile(auxPath).catch(() => null)
                postBibAuxSha = auxBuf ? createHash('sha256').update(auxBuf).digest('hex') : ''
                continue
              }
            }
          }
        }
      } else if (postBibAuxSha !== null) {
        const prevSha = postBibAuxSha
        postBibAuxSha = null
        if (runs < MAX_ENGINE_RUNS) {
          const auxBuf = await readFile(auxPath).catch(() => null)
          const nextSha = auxBuf ? createHash('sha256').update(auxBuf).digest('hex') : ''
          if (nextSha !== prevSha) continue
        }
      }
      if (runs >= MAX_ENGINE_RUNS || !needsRerun(log)) break
    }
  }

  const dirResolved = path.resolve(dir)
  const dirReal = await realpath(dirResolved).catch(() => dirResolved)
  const workResolved = options.workDir ? path.resolve(options.workDir) : null
  const workReal = workResolved ? await realpath(workResolved).catch(() => workResolved) : null
  const overlayResolved = options.overlayDir ? path.resolve(options.overlayDir) : null
  const overlayReal = overlayResolved ? await realpath(overlayResolved).catch(() => overlayResolved) : null
  const workBaseResolved = options.workBaseDir ? path.resolve(options.workBaseDir) : null
  const workBaseReal = workBaseResolved ? await realpath(workBaseResolved).catch(() => workBaseResolved) : null
  const overlayBaseResolved = options.overlayBaseDir ? path.resolve(options.overlayBaseDir) : null
  const overlayBaseReal = overlayBaseResolved ? await realpath(overlayBaseResolved).catch(() => overlayBaseResolved) : null
  const projResolved = options.projectDir ? path.resolve(options.projectDir) : null
  const outResolved = path.resolve(outDir)
  const outReal = await realpath(outResolved).catch(() => outResolved)

  const relIfInside = (rawAbs: string, absReal: string, baseResolved: string, baseReal: string): string | null => {
    if (isInside(baseResolved, rawAbs)) return path.relative(baseResolved, rawAbs)
    if (isInside(baseReal, absReal)) return path.relative(baseReal, absReal)
    if (isInside(baseReal, rawAbs)) return path.relative(baseReal, rawAbs)
    return null
  }

  const log = await readIfExists(logPath)
  const issues: Issue[] = await Promise.all(
    parseLog(log).map(async (issue) => {
      if (!issue.file) return issue
      const rawAbs = path.resolve(workResolved ?? dirResolved, issue.file)
      const absReal = await realpath(rawAbs).catch(() => rawAbs)
      if (workResolved && workReal) {
        const inWork = relIfInside(rawAbs, absReal, workResolved, workReal)
        if (inWork !== null) {
          return { ...issue, file: (inWork || path.basename(rawAbs)).split(path.sep).join('/') }
        }
      }
      if (workBaseResolved && workBaseReal && projResolved) {
        const inWorkBase = relIfInside(rawAbs, absReal, workBaseResolved, workBaseReal)
        if (inWorkBase !== null) {
          const mappedAbs = path.resolve(projResolved, inWorkBase)
          return { ...issue, file: path.relative(dirResolved, mappedAbs).split(path.sep).join('/') }
        }
      }
      if (overlayResolved && overlayReal) {
        const inOverlay = relIfInside(rawAbs, absReal, overlayResolved, overlayReal)
        if (inOverlay !== null) {
          return { ...issue, file: (inOverlay || path.basename(rawAbs)).split(path.sep).join('/') }
        }
      }
      if (overlayBaseResolved && overlayBaseReal && projResolved) {
        const inOverlayBase = relIfInside(rawAbs, absReal, overlayBaseResolved, overlayBaseReal)
        if (inOverlayBase !== null) {
          const mappedAbs = path.resolve(projResolved, inOverlayBase)
          return { ...issue, file: path.relative(dirResolved, mappedAbs).split(path.sep).join('/') }
        }
      }
      const inDir = relIfInside(rawAbs, absReal, dirResolved, dirReal)
      if (inDir !== null) {
        return { ...issue, file: (inDir || path.basename(rawAbs)).split(path.sep).join('/') }
      }
      const inOut = relIfInside(rawAbs, absReal, outResolved, outReal)
      if (inOut !== null) {
        return { ...issue, file: (inOut || path.basename(rawAbs)).split(path.sep).join('/') }
      }
      return { ...issue, file: rawAbs }
    })
  )
  const blgPath = path.join(outDir, `${base}.blg`)
  const extractBibFailure = async (rawOutput: string): Promise<string> => {
    const outLines = rawOutput
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line && /error|ERROR|FATAL|failed|I couldn't|I found no|unable|cannot|not found|died|lipo|Bibtex errors|bibliography files/i.test(line))
    if (outLines.length > 0) return outLines.slice(0, 5).join(' ')
    const blg = await readIfExists(blgPath)
    const blgLines = blg
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line && /ERROR|FATAL|I couldn't|I found no|doesn't match/i.test(line))
    if (blgLines.length > 0) return blgLines.slice(0, 5).join(' ')
    return rawOutput.trim().split(/\r?\n/).filter(Boolean).slice(-3).join(' ').slice(0, 300)
  }
  for (const step of steps) {
    if (step.missing) continue
    if ((step.tool === 'bibtex' || step.tool === 'biber') && step.code !== 0) {
      const detail = await extractBibFailure(step.output ?? '')
      issues.unshift({
        severity: 'error',
        file: null,
        line: null,
        message: `${step.tool} failed (exit ${step.code})${detail ? `: ${detail}` : '.'}`
      })
    } else if (step.tool === 'latexmk' && step.code !== 0 && !step.timedOut) {
      const out = step.output ?? ''
      const bibMatch =
        /\b(biber|bibtex)\b[^\n]*(?:error|failed|could not|unable|not found|died|lipo)|Collected error summary[\s\S]*?\b(biber|bibtex)\b|Failed to find one or more bibliography files/i.exec(
          out
        )
      if (bibMatch) {
        const bibToolName = (bibMatch[1] ?? bibMatch[2] ?? 'bibliography').toLowerCase()
        const detail = await extractBibFailure(out)
        issues.unshift({
          severity: 'error',
          file: null,
          line: null,
          message: `${bibToolName} failed${detail ? `: ${detail}` : '.'}`
        })
      }
    }
  }
  for (const warn of safeCtx?.warnings ?? []) {
    issues.push({ severity: 'warning', file: null, line: null, message: warn })
  }
  if (toolError && !missingEngine) issues.unshift({ severity: 'error', file: null, line: null, message: toolError })
  const requirements = await findRequirements({ log, steps, missingEngine, tools: options.tools, tex: options.tex, engine: options.engine, shellEscape: options.shellEscape })
  for (const requirement of [...requirements].reverse()) {
    const how = requirement.install[0] ? ` To install: ${requirement.install[0]}` : ''
    issues.unshift({ severity: 'error', file: null, line: null, message: `${requirement.title}.${how}`, requirement: requirement.key })
  }

  let pdfMtime = 0
  let pdfSize = 0
  let afterMtimeNs = 0n
  let afterSha256: string | null = null
  let pdfBytes: Buffer | null = null
  const afterStat = await stat(pdfPath, { bigint: true }).catch(() => null)
  if (afterStat?.isFile()) {
    const info = await stat(pdfPath)
    pdfMtime = info.mtimeMs
    pdfSize = info.size
    afterMtimeNs = afterStat.mtimeNs
    if (pdfSize > 0) {
      pdfBytes = await readFile(pdfPath).catch(() => null)
      if (pdfBytes) {
        afterSha256 = createHash('sha256').update(pdfBytes).digest('hex')
      }
    }
  }
  const errors = issues.filter((issue) => issue.severity === 'error').length
  const newlyProduced =
    pdfSize > 0 &&
    (!beforeExists || afterMtimeNs > beforeMtimeNs || afterSha256 !== beforeSha256)
  const upToDateReuse =
    pdfSize > 0 &&
    beforeExists &&
    !newlyProduced &&
    Boolean(options.useLatexmk && options.tools.latexmk) &&
    !options.signal?.aborted &&
    !toolError &&
    errors === 0 &&
    steps.some((s) => s.tool === 'latexmk' && s.code === 0 && !s.timedOut)
  const produced = newlyProduced || upToDateReuse
  const pdfUnchanged =
    produced &&
    afterSha256 !== null &&
    (options.knownPdfSha256 !== undefined
      ? Boolean(options.knownPdfSha256) && afterSha256 === options.knownPdfSha256
      : beforeExists && afterSha256 === beforeSha256)
  return {
    ok: produced && errors === 0,
    produced,
    pdfUnchanged,
    pdfPath: pdfMtime > 0 ? pdfPath : null,
    pdfBytes,
    pdfSha256: afterSha256,
    pdfSize,
    pdfMtime,
    issues,
    requirements,
    steps,
    engine: options.engine,
    usedLatexmk: Boolean(options.useLatexmk && options.tools.latexmk),
    usedPreamble: Boolean(format),
    durationMs: Date.now() - started,
    logText: log,
    logTail: log.slice(-LOG_TAIL_BYTES)
  }
}

export const GENERATED = new Set([
  '.aux', '.log', '.fls', '.fdb_latexmk', '.synctex', '.gz', '.bbl', '.blg', '.bcf', '.xml', '.toc',
  '.lof', '.lot', '.out', '.nav', '.snm', '.vrb', '.xdv', '.dvi', '.idx', '.ind', '.ilg', '.glo',
  '.gls', '.glg', '.ist', '.acn', '.acr', '.alg', '.loa', '.lol', '.thm', '.run', '.pyg', '.swp', '.tmp'
])
