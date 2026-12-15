// SPDX-License-Identifier: MIT
// Portions derived from shakedm100/orca-latex-preview (MIT, © 2026 Shaked M.); modified for Lumen TeX.
import { createHash } from 'node:crypto'
import { mkdir, readFile, realpath, stat, writeFile } from 'node:fs/promises'
import * as path from 'node:path'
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

export interface CompileOptions {
  root: string
  engine: 'pdflatex' | 'xelatex' | 'lualatex'
  tools: Record<string, string | null>
  tex: TexDistributionInfo
  searchDirs: string[]
  useLatexmk: boolean
  outDir: string
  overlayDir?: string
  shellEscape: boolean
  trustProjectLatexmkrc?: boolean
  forceRebuild?: boolean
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
  if (format) {
    args.push(buildLatexmkEngineArg(engine, engineCommand, format.name, shellEscape, platform))
  }
  if (outDir !== dir) args.push(`-outdir=${outDir}`)
  args.push(safeTexInputArg(file))
  return args
}

async function hashSearchFile(
  name: string,
  searchRoots: string[]
): Promise<{ cleanRel: string; digest: string } | null> {
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(name)) return null
  const segs = relativeSegments(name)
  if (!segs || segs.length === 0) return null
  const cleanRel = segs.join('/')
  let foundDigest = 'missing'
  for (const root of searchRoots) {
    const rootResolved = path.resolve(root)
    const abs = path.resolve(rootResolved, cleanRel)
    if (!isInside(rootResolved, abs)) continue
    const st = await stat(abs).catch(() => null)
    if (!st || !st.isFile()) continue
    const buf = await readFile(abs).catch(() => null)
    if (!buf) return null
    foundDigest = createHash('sha256').update(buf).digest('hex')
    break
  }
  return { cleanRel, digest: foundDigest }
}

async function auxTreeHasBibdata(outDir: string, base: string): Promise<boolean> {
  const outDirResolved = path.resolve(outDir)
  const outDirReal = await realpath(outDirResolved).catch(() => outDirResolved)
  const visited = new Set<string>()
  const queue: Array<{ rel: string; depth: number }> = [{ rel: `${base}.aux`, depth: 0 }]
  while (queue.length > 0) {
    const { rel, depth } = queue.shift()!
    if (depth > MAX_AUX_DEPTH) return false
    const segs = relativeSegments(rel)
    if (!segs || segs.length === 0) continue
    const cleanRel = segs.join('/')
    if (visited.has(cleanRel)) continue
    if (visited.size >= MAX_AUX_FILES) return false
    visited.add(cleanRel)
    const abs = path.resolve(outDirResolved, cleanRel)
    if (!isInside(outDirResolved, abs)) continue
    const absReal = await realpath(abs).catch(() => null)
    if (!absReal || !isInside(outDirReal, absReal)) continue
    const text = await readFile(absReal, 'utf8').catch(() => null)
    if (text === null) continue
    if (/\\bibdata\{/.test(text)) return true
    for (const m of text.matchAll(/\\@input\{([^}]+)\}/g)) {
      const childRel = m[1].trim()
      if (childRel) queue.push({ rel: childRel, depth: depth + 1 })
    }
  }
  return false
}

async function computeBibFingerprint({
  bibTool,
  bibToolCmd,
  dir,
  outDir,
  overlayDir,
  base
}: {
  bibTool: 'bibtex' | 'biber'
  bibToolCmd: string | null
  dir: string
  outDir: string
  overlayDir?: string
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
  const bibNames = new Set<string>()
  const styleNames = new Set<string>()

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
    for (const m of bcfText.matchAll(/<bcf:bibstyle\b[^>]*>([^<]+)<\/bcf:bibstyle>/gi)) {
      const style = m[1].trim()
      if (style) {
        styleNames.add(style.endsWith('.bbx') ? style : `${style}.bbx`)
        styleNames.add(style.endsWith('.dbx') ? style : `${style}.dbx`)
      }
    }
    for (const m of bcfText.matchAll(/<bcf:citestyle\b[^>]*>([^<]+)<\/bcf:citestyle>/gi)) {
      const style = m[1].trim()
      if (style) {
        styleNames.add(style.endsWith('.cbx') ? style : `${style}.cbx`)
        styleNames.add(style.endsWith('.dbx') ? style : `${style}.dbx`)
      }
    }
    for (const m of bcfText.matchAll(/<bcf:key>\s*(bibstyle|citestyle)\s*<\/bcf:key>\s*<bcf:value>\s*([^<]+?)\s*<\/bcf:value>/gi)) {
      const kind = m[1].toLowerCase()
      const style = m[2].trim()
      if (style) {
        styleNames.add(
          kind === 'bibstyle'
            ? style.endsWith('.bbx')
              ? style
              : `${style}.bbx`
            : style.endsWith('.cbx')
              ? style
              : `${style}.cbx`
        )
        styleNames.add(style.endsWith('.dbx') ? style : `${style}.dbx`)
      }
    }
    styleNames.add('biber.conf')
    styleNames.add('biblatex.cfg')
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
        if (name) styleNames.add(name.endsWith('.bst') ? name : `${name}.bst`)
      }
      for (const m of text.matchAll(/\\@input\{([^}]+)\}/g)) {
        const childRel = m[1].trim()
        if (childRel) queue.push({ rel: childRel, depth: depth + 1 })
      }
    }
  }

  const searchRoots = [overlayDir, dir].filter((x): x is string => Boolean(x))
  for (const name of [...bibNames].sort()) {
    const entry = await hashSearchFile(name, searchRoots)
    if (!entry) return null
    hash.update(`bib:${entry.cleanRel}:${entry.digest}\0`)
  }
  for (const name of [...styleNames].sort()) {
    const entry = await hashSearchFile(name, searchRoots)
    if (!entry) return null
    hash.update(`style:${entry.cleanRel}:${entry.digest}\0`)
  }

  return hash.digest('hex')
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

  let format: PreparedFormat | null = null
  if (options.preambleCache) {
    const dir = path.dirname(options.root)
    const overlayRoot = options.overlayDir ? path.join(options.overlayDir, path.basename(options.root)) : null
    const text = (overlayRoot && (await readIfExists(overlayRoot))) || (await readIfExists(options.root))
    try {
      await mkdir(options.outDir, { recursive: true })
      format = await options.preambleCache.prepare({
        root: options.root,
        engine: options.engine,
        tools: options.tools,
        env: buildEnv(options, dir),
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
  const result = await compileOnce(options, format)
  if (format && format.entry.state === 'ready' && !options.signal?.aborted) {
    const errors = result.issues.filter((issue) => issue.severity === 'error').length
    if (errors === 0) options.preambleCache?.trust(format.entry)
    else {
      const plain = await compileOnce(options, null)
      const plainErrors = plain.issues.filter((issue) => issue.severity === 'error').length
      if (plainErrors < errors) options.preambleCache?.reject(options.root)
      else options.preambleCache?.trust(format.entry)
      return { ...plain, durationMs: Date.now() - started }
    }
  }
  return { ...result, durationMs: Date.now() - started }
}

function buildEnv(options: CompileOptions, dir: string): NodeJS.ProcessEnv {
  const texInputs = [...new Set([options.overlayDir, options.outDir, dir].filter((entry): entry is string => Boolean(entry))), '']
  return {
    ...process.env,
    PATH: [...options.searchDirs, process.env.PATH ?? ''].join(path.delimiter),
    max_print_line: '10000',
    error_line: '254',
    half_error_line: '238',
    TEXINPUTS: texInputs.join(path.delimiter),
    BIBINPUTS: [options.overlayDir, dir, ''].filter((entry): entry is string => entry !== undefined).join(path.delimiter),
    BSTINPUTS: [options.overlayDir, dir, ''].filter((entry): entry is string => entry !== undefined).join(path.delimiter),
    TEXFORMATS: [options.outDir, ''].join(path.delimiter)
  }
}

async function compileOnce(options: CompileOptions, format: PreparedFormat | null): Promise<LocalCompileOutput> {
  const started = Date.now()
  const dir = path.dirname(options.root)
  const file = path.basename(options.root)
  const base = file.replace(/\.[^.]+$/, '')
  const outDir = options.outDir
  const pdfPath = path.join(outDir, `${base}.pdf`)
  const logPath = path.join(outDir, `${base}.log`)
  await mkdir(outDir, { recursive: true })

  const env = buildEnv(options, dir)
  const common = ['-interaction=nonstopmode', '-file-line-error', '-synctex=1', '-recorder', options.shellEscape ? '-shell-escape' : '-no-shell-escape']
  if (outDir !== dir) common.push(`-output-directory=${outDir}`)

  const beforeStat = await stat(pdfPath, { bigint: true }).catch(() => null)
  const beforeExists = Boolean(beforeStat?.isFile())
  const beforeMtimeNs = beforeExists ? beforeStat!.mtimeNs : 0n
  const beforeSha256 = beforeExists
    ? createHash('sha256')
        .update(await readFile(pdfPath).catch(() => Buffer.alloc(0)))
        .digest('hex')
    : null
  const steps: BuildStep[] = []
  let toolError: string | null = null

  const engineCommand = options.tools[options.engine]
  const missingEngine = engineCommand ? null : options.engine
  if (missingEngine) {
    toolError = `${options.engine} is not installed.`
  } else if (options.useLatexmk && options.tools.latexmk) {
    const rc = latexmkRcArgs({ dir, trustProjectRc: Boolean(options.trustProjectLatexmkrc) })
    const metaPath = path.join(outDir, '.lumen-compile-meta.json')
    const metaKey = createHash('sha256')
      .update(
        JSON.stringify({
          engine: options.engine,
          engineCommand,
          latexmk: options.tools.latexmk,
          shellEscape: options.shellEscape,
          trustProjectLatexmkrc: Boolean(options.trustProjectLatexmkrc),
          rc
        })
      )
      .digest('hex')
    const prevMeta = await readFile(metaPath, 'utf8')
      .then((s) => JSON.parse(s) as { key?: string })
      .catch(() => null)
    const forceRebuild = Boolean(options.forceRebuild) || prevMeta?.key !== metaKey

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
    const result = await runProcessWithGroupKill(options.tools.latexmk, args, {
      cwd: dir,
      env,
      signal: options.signal,
      timeoutMs: STEP_TIMEOUT_MS,
      maxOutputBytes: 4 * LOG_TAIL_BYTES
    })
    steps.push({ tool: 'latexmk', code: result.code, timedOut: result.timedOut })
    if (!result.aborted) {
      await writeFile(metaPath, JSON.stringify({ key: metaKey })).catch(() => {})
    }
    if (result.code !== 0 && !(await exists(logPath))) toolError = result.output.trim().slice(-2000)
  } else {
    let runs = 0
    let bibDone = false
    const safeFile = safeTexInputArg(file)
    for (;;) {
      if (options.signal?.aborted) break
      const result = await runProcessWithGroupKill(
        engineCommand!,
        [...common, ...(format ? [`-fmt=${format.name}`] : []), '--', safeFile],
        {
          cwd: dir,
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
        let bibTool: 'biber' | 'bibtex' | null = null
        let bibArgs: string[] = []
        if (await exists(bcf)) {
          bibTool = 'biber'
          bibArgs = [`--input-directory=${dir}`, `--output-directory=${outDir}`, '--', base]
        } else if (await auxTreeHasBibdata(outDir, base)) {
          bibTool = 'bibtex'
          bibArgs = [safeTexInputArg(base)]
        }
        if (bibTool) {
          if (!options.tools[bibTool]) {
            steps.push({ tool: bibTool, code: -1, missing: true })
          } else {
            const bblExists = await exists(path.join(outDir, `${base}.bbl`))
            const bibMetaPath = path.join(outDir, '.lumen-bib.meta.json')
            const bibFingerprint = await computeBibFingerprint({
              bibTool,
              bibToolCmd: options.tools[bibTool] ?? null,
              dir,
              outDir,
              overlayDir: options.overlayDir,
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
              if (runs < MAX_ENGINE_RUNS && !bib.aborted) continue
            }
          }
        }
      }
      if (runs >= MAX_ENGINE_RUNS || !needsRerun(log)) break
    }
  }

  const dirResolved = path.resolve(dir)
  const dirReal = await realpath(dirResolved).catch(() => dirResolved)
  const overlayResolved = options.overlayDir ? path.resolve(options.overlayDir) : null
  const overlayReal = overlayResolved ? await realpath(overlayResolved).catch(() => overlayResolved) : null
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
      const rawAbs = path.resolve(dirResolved, issue.file)
      const absReal = await realpath(rawAbs).catch(() => rawAbs)
      if (overlayResolved && overlayReal) {
        const inOverlay = relIfInside(rawAbs, absReal, overlayResolved, overlayReal)
        if (inOverlay !== null) {
          return { ...issue, file: (inOverlay || path.basename(rawAbs)).split(path.sep).join('/') }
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
  for (const step of steps) {
    if (step.missing) continue
    else if ((step.tool === 'bibtex' || step.tool === 'biber') && step.code !== 0) {
      const detail = (step.output ?? '').split('\n').filter((line) => /error|ERROR|I couldn't|I found no/.test(line)).slice(0, 5).join(' ')
      issues.unshift({ severity: 'warning', file: null, line: null, message: `${step.tool} failed${detail ? `: ${detail}` : '.'}` })
    }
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
  const pdfUnchanged = produced && beforeExists && afterSha256 !== null && afterSha256 === beforeSha256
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
