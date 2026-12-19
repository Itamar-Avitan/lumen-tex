// SPDX-License-Identifier: MIT
// Portions derived from wooseungw/rich-tex-editor (MIT, © 2026 Seungwoo Woo); modified for Lumen TeX.
import { spawn } from 'node:child_process'
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import type { Dependency } from './cache'
import {
  assemble,
  defaultPreamble,
  impliedPackages,
  NO_EDITS,
  preparePreamble,
  reducedPreamble,
  statementAt,
  type Assembly,
  type PreambleEdits,
  type SnippetMode
} from './document'
import { loadedPackages, type EngineChoice } from './engine'
import { parseLog, recordedInputs, type TexError } from './log'
import { finishSvg, type Drawn } from './svg'
import { scriptFiles, scriptSetup, type ScriptSetup } from './scripts'
import { capture, pdfConverter, plansFor, type Plan, type Toolchain } from './toolchain'

export type { Dependency }

export interface CompileInput {
  preamble: string
  snippet: string
  mode: SnippetMode
  engine: EngineChoice
  texInputs: string[]
  tools: Toolchain
  signal?: AbortSignal
  timeoutMs?: number
  deadline?: number
}

export type CompileResult =
  | {
      ok: true
      drawn: Drawn
      label: string
      notes: string[]
      deps: Dependency[]
      fontSize: number | null
    }
  | {
      ok: false
      reason: 'error' | 'timeout' | 'cancelled' | 'unavailable' | 'busy'
      message: string
      where: 'picture' | 'preamble' | 'file' | 'other'
      line: number | null
      file: string | null
      context: string
      label: string
      notes: string[]
      deps: Dependency[]
    }

const MAX_ATTEMPTS = 12
const MAX_PREAMBLE_DROPS = 3
const MAX_SVG_BYTES = 8 * 1024 * 1024
const MAX_LOG_BYTES = 4 * 1024 * 1024
const DEFAULT_TIMEOUT_MS = 25000
const MAX_RUN_BYTES = 64 * 1024 * 1024

interface Run {
  code: number | null
  timedOut: boolean
  cancelled: boolean
  tooLarge: boolean
}

async function folderBytes(dir: string): Promise<number> {
  let total = 0
  for (const name of await fs.readdir(dir).catch(() => [] as string[])) {
    const stat = await fs.stat(path.join(dir, name)).catch(() => null)
    if (stat?.isFile()) total += stat.size
  }
  return total
}

export function run(program: string, args: string[], cwd: string, env: NodeJS.ProcessEnv, timeoutMs: number, signal?: AbortSignal): Promise<Run> {
  return new Promise((resolve) => {
    if (signal?.aborted || timeoutMs <= 0) return resolve({ code: null, timedOut: timeoutMs <= 0, cancelled: !!signal?.aborted, tooLarge: false })
    const posix = process.platform !== 'win32'
    const child = spawn(program, args, { cwd, env, stdio: ['ignore', 'ignore', 'ignore'], detached: posix, windowsHide: true })
    let timedOut = false
    let cancelled = false
    let tooLarge = false
    const kill = () => {
      try {
        if (posix && child.pid) process.kill(-child.pid, 'SIGKILL')
        else if (child.pid) spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true })
      } catch {
        // already gone
      }
    }
    const timer = setTimeout(() => {
      timedOut = true
      kill()
    }, timeoutMs)
    let measuring = false
    const watch = setInterval(() => {
      if (measuring) return
      measuring = true
      void folderBytes(cwd).then((bytes) => {
        measuring = false
        if (bytes > MAX_RUN_BYTES && !tooLarge) {
          tooLarge = true
          kill()
        }
      })
    }, 250)
    const onAbort = () => {
      cancelled = true
      kill()
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    const done = (code: number | null) => {
      clearTimeout(timer)
      clearInterval(watch)
      signal?.removeEventListener('abort', onAbort)
      resolve({ code, timedOut, cancelled, tooLarge })
    }
    child.on('error', () => done(-1))
    child.on('close', (code) => done(code))
  })
}

const readText = async (file: string, max: number) => {
  const handle = await fs.open(file, 'r').catch(() => null)
  if (!handle) return null
  try {
    const stat = await handle.stat()
    const buffer = Buffer.alloc(Math.min(stat.size, max))
    await handle.read(buffer, 0, buffer.length, 0)
    return buffer.toString('utf8')
  } finally {
    await handle.close()
  }
}

export function placeError(error: TexError, assembly: Assembly, afterBegin: boolean):
  | { where: 'picture'; line: number }
  | { where: 'preamble'; line: number }
  | { where: 'file' }
  | { where: 'other' } {
  const ours = error.file === null || error.file === 'snippet.tex'
  if (!ours) return { where: 'file' }
  const line = error.line
  if (line === null) return afterBegin ? { where: 'picture', line: 1 } : { where: 'other' }
  const { snippetFirst, snippetCount, preambleFirst, preambleCount } = assembly
  if (line >= snippetFirst && line < snippetFirst + snippetCount) return { where: 'picture', line: line - snippetFirst + 1 }
  if (line >= snippetFirst + snippetCount && line <= snippetFirst + snippetCount + 2) return { where: 'picture', line: snippetCount }
  if (line >= preambleFirst && line < preambleFirst + preambleCount) return { where: 'preamble', line: line - preambleFirst + 1 }
  return { where: 'other' }
}

const scriptFilesFound = new Map<string, Promise<Set<string>>>()

async function scripts(tools: Toolchain, text: string, env: NodeJS.ProcessEnv): Promise<ScriptSetup> {
  if (!/[^\u0000-\u024f\u2000-\u2bff]/.test(text)) return { engine: 'pdflatex', lines: [], names: [] }
  const key = tools.bin.kpsewhich ?? ''
  let found = scriptFilesFound.get(key)
  if (!found) {
    found = (async () => {
      const names = scriptFiles()
      const out = tools.bin.kpsewhich ? ((await capture(tools.bin.kpsewhich, names, 8000, env)) ?? '') : ''
      const set = new Set<string>()
      for (const line of out.split(/\r?\n/)) {
        const base = line.trim().replace(/^.*[\\/]/, '')
        if (base) set.add(base)
      }
      return set
    })()
    scriptFilesFound.set(key, found)
  }
  const set = await found
  return scriptSetup(text, (file) => set.has(file))
}

async function installedPackages(tools: Toolchain, names: string[], env: NodeJS.ProcessEnv): Promise<Set<string>> {
  const found = new Set<string>()
  if (!tools.bin.kpsewhich || names.length === 0) return found
  const out = (await capture(tools.bin.kpsewhich, names.map((n) => `${n}.sty`), 8000, env)) ?? ''
  for (const line of out.split(/\r?\n/)) {
    const m = /([^/\\]+)\.sty$/.exec(line.trim())
    if (m) found.add(m[1])
  }
  return found
}

export const literalFolder = (dir: string) => !/[:;${}]/.test(process.platform === 'win32' ? dir.slice(2) : dir) && !dir.includes('\0')

function texEnv(tools: Toolchain, program: string, cwd: string, texInputs: string[], lua: boolean): NodeJS.ProcessEnv {
  const sep = process.platform === 'win32' ? ';' : ':'
  texInputs = texInputs.filter(literalFolder)
  const base = process.env
  const env: NodeJS.ProcessEnv = {}
  for (const key of ['HOME', 'USERPROFILE', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TMPDIR', 'TEMP', 'TMP', 'SystemRoot', 'SYSTEMROOT', 'WINDIR', 'PATHEXT', 'APPDATA', 'LOCALAPPDATA']) {
    if (base[key] !== undefined) env[key] = base[key]
  }
  env.PATH = [path.dirname(program), base.PATH ?? ''].filter(Boolean).join(sep)
  env.TEXINPUTS = texInputs.length ? `${texInputs.join(sep)}${sep}` : ''
  if (!env.TEXINPUTS) delete env.TEXINPUTS
  env.openout_any = 'p'
  env.openin_any = lua ? 'r' : 'p'
  env.shell_escape = 'f'
  env.max_print_line = '1000'
  env.error_line = '254'
  env.half_error_line = '238'
  env.TEXMFOUTPUT = cwd
  return env
}

async function convert(plan: Plan, tools: Toolchain, cwd: string, env: NodeJS.ProcessEnv, timeoutMs: number, signal: AbortSignal | undefined, depthPt: number | null, postscript: boolean): Promise<Drawn | string> {
  if (plan.route === 'pdf') {
    const converter = pdfConverter(tools)
    if (!converter) return 'no PDF to SVG converter (pdftocairo or mutool) was found'
    const args = converter.kind === 'pdftocairo' ? ['-svg', '-f', '1', '-l', '1', 'snippet.pdf', 'rte.svg'] : ['draw', '-F', 'svg', '-o', 'rte.svg', 'snippet.pdf', '1']
    const done = await run(converter.program, args, cwd, env, timeoutMs, signal)
    if (done.cancelled) return 'cancelled'
    if (done.timedOut) return `${converter.kind} took too long`
    if (done.tooLarge) return 'the drawing is larger than 64 MB'
    const svg = await readText(path.join(cwd, 'rte.svg'), MAX_SVG_BYTES + 1)
    if (!svg) return `${converter.kind} wrote no SVG`
    if (svg.length > MAX_SVG_BYTES) return 'the drawing is larger than 8 MB'
    return finishSvg(svg, depthPt) ?? `${converter.kind} wrote an SVG without a size`
  }
  const input = plan.route === 'xdv' ? 'snippet.xdv' : 'snippet.dvi'
  const off = postscript ? 'pdf,html,em,tpic' : 'ps,pdf,html,em,tpic'
  const args = ['--no-fonts', '--page=1-', '--output=rte-%p.svg', `--no-specials=${off}`, input]
  const done = await run(tools.bin.dvisvgm as string, args, cwd, env, timeoutMs, signal)
  if (done.cancelled) return 'cancelled'
  if (done.timedOut) return 'dvisvgm took too long'
  if (done.tooLarge) return 'the drawing is larger than 64 MB'
  const pages = (await fs.readdir(cwd)).filter((name) => /^rte-\d+\.svg$/.test(name)).sort((a, b) => Number(a.slice(4, -4)) - Number(b.slice(4, -4)))
  for (const page of pages) {
    const svg = await readText(path.join(cwd, page), MAX_SVG_BYTES + 1)
    if (!svg) continue
    if (svg.length > MAX_SVG_BYTES) return 'the drawing is larger than 8 MB'
    if (!svg.includes('rte-base')) continue
    return finishSvg(svg, depthPt) ?? 'dvisvgm wrote an SVG without a size'
  }
  return 'dvisvgm wrote no picture'
}

async function dependencies(cwd: string, texInputs: string[], aliasToOriginal: Map<string, string> = new Map()): Promise<Dependency[]> {
  const fls = await readText(path.join(cwd, 'snippet.fls'), MAX_LOG_BYTES)
  if (!fls) return []
  const roots = texInputs.map((dir) => path.resolve(dir))
  const out: Dependency[] = []
  for (const file of recordedInputs(fls)) {
    const abs = path.resolve(cwd, file)
    const matchedRoot = roots.find((root) => abs === root || abs.startsWith(root + path.sep))
    if (!matchedRoot) continue
    const origRoot = aliasToOriginal.get(matchedRoot)
    const resolvedFile = origRoot ? path.join(origRoot, path.relative(matchedRoot, abs)) : abs
    const stat = await fs.stat(resolvedFile).catch(() => null)
    if (stat?.isFile()) out.push({ file: resolvedFile, size: stat.size, mtimeMs: stat.mtimeMs })
    if (out.length >= 64) break
  }
  return out
}

const ROUTE_LIMITS = /Cannot run pipe command|not in PDF mode|pdfTeX error|requires? (?:pdf|PDF)|Cannot determine size of graphic|Unknown graphics extension/
const needsPostScript = (snippet: string) => /\\begin\s*\{pspicture\*?\}|\\ps[a-z]+\b|\\rput\b|\\uput\b/.test(snippet)

export async function compilePicture(input: CompileInput): Promise<CompileResult> {
  const { tools, signal } = input
  const deadline = input.deadline ?? Number.POSITIVE_INFINITY
  const budget = () => Math.min(input.timeoutMs ?? DEFAULT_TIMEOUT_MS, deadline - Date.now())
  const notes: string[] = []
  let lastDeps: Dependency[] = []
  let plans = plansFor(input.engine.engine, tools, needsPostScript(input.snippet))
  const fail = (reason: 'error' | 'timeout' | 'cancelled' | 'unavailable' | 'busy', message: string, extra: Partial<Extract<CompileResult, { ok: false }>> = {}): CompileResult => ({
    ok: false,
    reason,
    message,
    where: 'other',
    line: null,
    file: null,
    context: '',
    label: plans[0]?.label ?? input.engine.engine,
    notes: notes.map((n) => n.replace(/: drew with /, ': tried ')),
    deps: [],
    ...extra
  })
  if (tools.distribution.startsWith('MiKTeX')) {
    return fail('unavailable', 'Drawing with MiKTeX is not supported yet (its file-access limits are not set up); TeX Live works')
  }
  if (plans.length === 0) {
    if (!tools.bin.latex && !tools.bin.xelatex && !tools.bin.lualatex) return fail('unavailable', 'No TeX installation was found on this computer')
    if (!tools.bin.dvisvgm && !pdfConverter(tools)) return fail('unavailable', 'dvisvgm was not found (it comes with TeX Live and MiKTeX)')
    if (needsPostScript(input.snippet)) return fail('unavailable', 'PSTricks pictures need Ghostscript for dvisvgm, or pdftocairo with XeLaTeX')
    return fail('unavailable', `${input.engine.engine} cannot be drawn here: install pdftocairo (poppler) or mutool`)
  }

  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'lumen-tex-picture-'))
  try {
    const effectiveTexInputs: string[] = []
    const aliasToOriginal = new Map<string, string>()
    let aliasIdx = 0
    for (const rawDir of input.texInputs) {
      if (!rawDir || rawDir.includes('\0')) continue
      if (literalFolder(rawDir)) {
        effectiveTexInputs.push(rawDir)
        continue
      }
      const aliasDir = path.join(cwd, `.lumen-in-${aliasIdx++}`)
      try {
        await fs.symlink(rawDir, aliasDir, process.platform === 'win32' ? 'junction' : 'dir')
        if (literalFolder(aliasDir)) {
          effectiveTexInputs.push(aliasDir)
          aliasToOriginal.set(path.resolve(aliasDir), path.resolve(rawDir))
        } else {
          notes.push(`warning: could not build TeX-safe alias for search path: ${rawDir}`)
        }
      } catch {
        notes.push(`warning: skipped search path with TeX-unsafe characters: ${rawDir}`)
      }
    }
    let planIndex = 0
    let preamble = input.preamble
    if (!input.preamble.trim()) {
      const setup = await scripts(tools, input.snippet, process.env)
      preamble = defaultPreamble(input.snippet, setup.lines)
      if (setup.engine === 'xelatex' && input.engine.engine !== 'xelatex') {
        const xe = plansFor('xelatex', tools, needsPostScript(input.snippet))
        if (xe.length) plans = xe
      }
      notes.push(`no preamble: drew with TikZ and common libraries${setup.names.length ? ` (${setup.names.join(', ')})` : ''}`)
    }
    let stage: 'full' | 'reduced' | 'default' = input.preamble.trim() ? 'full' : 'default'
    let drops = 0
    let reducedSetup: ScriptSetup | null = null
    let edits: PreambleEdits = { ...NO_EDITS, dropLines: [], dropPackages: [] }
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      if (budget() <= 0) return attempt === 0 ? fail('busy', 'waited too long for other pictures') : fail('timeout', 'drawing took too long', { deps: lastDeps })
      const plan = plans[planIndex]
      const env = texEnv(tools, plan.program, cwd, effectiveTexInputs, plan.args.includes('--nosocket'))
      const assembly = assemble({ preamble: preparePreamble(preamble, plan.route, edits), snippet: input.snippet, mode: input.mode, route: plan.route })
      for (const name of await fs.readdir(cwd)) if (name.startsWith('snippet.') || name.startsWith('rte')) await fs.rm(path.join(cwd, name), { force: true })
      await fs.writeFile(path.join(cwd, 'snippet.tex'), assembly.source)
      const limit = budget()
      const batchPreamble = stage === 'reduced' || (stage === 'full' && (edits.dropLines.length > 0 || edits.articleClass || edits.dropPackages.length > 0))
      const args = batchPreamble ? plan.args.filter((a) => a !== '-halt-on-error') : plan.args
      const done = await run(plan.program, [...args, 'snippet.tex'], cwd, env, limit, signal)
      if (done.cancelled) return fail('cancelled', 'cancelled')
      if (done.timedOut) return fail('timeout', `${plan.label} took longer than ${Math.max(1, Math.round(limit / 1000))} s`, { label: plan.label, deps: lastDeps })
      if (done.tooLarge) return fail('error', `the picture wrote more than ${MAX_RUN_BYTES / 1024 / 1024} MB of files`, { label: plan.label, deps: lastDeps })
      const log = (await readText(path.join(cwd, 'snippet.log'), MAX_LOG_BYTES)) ?? ''
      const summary = parseLog(log)
      const outputName = plan.route === 'pdf' ? 'snippet.pdf' : plan.route === 'xdv' ? 'snippet.xdv' : 'snippet.dvi'
      const produced = await fs.stat(path.join(cwd, outputName)).then((s) => s.size > 0, () => false)
      const deps = await dependencies(cwd, effectiveTexInputs, aliasToOriginal)
      lastDeps = deps
      if (!summary.error && produced && done.code === 0) {
        const box = summary.boxes[0]
        const drawn = await convert(plan, tools, cwd, env, budget(), signal, box ? box.depth : null, needsPostScript(input.snippet))
        if (typeof drawn !== 'string') {
          return { ok: true, drawn, label: plan.label, notes, deps, fontSize: summary.fontSize }
        }
        if (drawn === 'cancelled') return fail('cancelled', 'cancelled')
        if (planIndex + 1 < plans.length) {
          planIndex++
          continue
        }
        return fail('error', drawn, { label: plan.label, deps })
      }

      const error: TexError = summary.error ?? {
        message: log ? 'TeX stopped without a picture' : `${plan.label} did not run`,
        file: null,
        line: null,
        context: '',
        missing: null,
        afterBegin: summary.fontSize !== null
      }
      const afterBegin = error.afterBegin
      const place = placeError(error, assembly, afterBegin)
      const preambleErrors = summary.errors.filter((e) => !e.afterBegin)

      if (planIndex + 1 < plans.length && ROUTE_LIMITS.test(error.message)) {
        planIndex++
        continue
      }

      const missingClass = preambleErrors.find((e) => e.missing && /\.cls$/.test(e.missing))
      if (missingClass?.missing && !edits.articleClass) {
        edits = { ...edits, articleClass: true }
        notes.push(`class ${missingClass.missing.replace(/\.cls$/, '')} is not installed here: drew with article`)
        continue
      }
      const loaded = new Set(loadedPackages(preamble))
      const missingPkgs = [
        ...new Set(
          preambleErrors
            .map((e) => e.missing)
            .filter((m): m is string => !!m && /\.sty$|^[^.]+$/.test(m))
            .map((m) => m.replace(/\.sty$/, ''))
            .filter((name) => loaded.has(name) && !edits.dropPackages.includes(name))
        )
      ]
      if (missingPkgs.length > 0) {
        edits = { ...edits, dropPackages: [...edits.dropPackages, ...missingPkgs] }
        if (stage === 'full') for (const name of missingPkgs) notes.push(`package ${name} is not installed here`)
        continue
      }
      if (place.where === 'picture' || (place.where === 'file' && afterBegin) || (error.missing && afterBegin)) {
        return fail('error', error.message, {
          where: place.where === 'picture' ? 'picture' : 'file',
          line: place.where === 'picture' ? place.line : error.line,
          file: place.where === 'picture' ? null : (error.missing ?? error.file),
          context: error.context,
          label: plan.label,
          deps
        })
      }
      if (place.where === 'preamble' && stage !== 'default' && drops < MAX_PREAMBLE_DROPS) {
        const alreadyDropped = new Set(edits.dropLines)
        const toDrop = new Set<number>()
        const droppedStarts: number[] = []
        for (const e of preambleErrors) {
          const p = placeError(e, assembly, false)
          if (p.where !== 'preamble') continue
          const statement = statementAt(preamble, p.line)
          const lines = statement ? Array.from({ length: statement.last - statement.first + 1 }, (_, i) => statement.first + i) : [p.line]
          let addedAny = false
          for (const n of lines) {
            if (!alreadyDropped.has(n) && !toDrop.has(n)) {
              toDrop.add(n)
              addedAny = true
            }
          }
          if (addedAny) droppedStarts.push(statement ? statement.first : p.line)
        }
        if (toDrop.size > 0) {
          drops++
          edits = { ...edits, dropLines: [...edits.dropLines, ...toDrop] }
          if (stage === 'full') {
            if (droppedStarts.length === 1) {
              notes.push(`skipped preamble line ${droppedStarts[0]}: ${error.message.slice(0, 120)}`)
            } else {
              const shown = droppedStarts.slice(0, 5).join(', ') + (droppedStarts.length > 5 ? ', …' : '')
              notes.push(`skipped ${droppedStarts.length} preamble statements (lines ${shown}): ${error.message.slice(0, 120)}`)
            }
          }
          continue
        }
      }
      const nextProgram = plans.slice(planIndex + 1).findIndex((p) => p.program !== plan.program)
      if (stage === 'full' && nextProgram >= 0) {
        planIndex += nextProgram + 1
        continue
      }
      if (stage === 'full') {
        stage = 'reduced'
        drops = 0
        const raw = input.preamble || preamble
        const candidates = [...new Set([...loadedPackages(raw), ...impliedPackages(raw)])]
        const installed = await installedPackages(tools, candidates, env)
        const setup = await scripts(tools, input.snippet, env)
        reducedSetup = setup
        let engine = input.engine.engine
        const wanted = setup.engine === 'xelatex' ? 'xelatex' : engine === 'lualatex' || engine === 'xelatex' ? 'pdflatex' : null
        if (wanted && wanted !== engine) {
          const next = plansFor(wanted, tools, needsPostScript(input.snippet))
          if (next.length) {
            plans = next
            engine = wanted
          }
        }
        planIndex = 0
        preamble = reducedPreamble(raw, input.snippet, engine, (name) => installed.has(name), setup.lines)
        edits = { ...NO_EDITS, dropLines: [], dropPackages: [] }
        notes.push(`the preamble did not compile here (${error.message.slice(0, 80)}): drew with a reduced one`)
        continue
      }
      if (stage === 'reduced' && !afterBegin) {
        stage = 'default'
        drops = 0
        planIndex = 0
        preamble = defaultPreamble(input.snippet, reducedSetup?.lines ?? [])
        edits = { ...NO_EDITS, dropLines: [], dropPackages: [] }
        continue
      }
      return fail('error', error.message, { where: place.where === 'preamble' ? 'preamble' : 'other', line: error.line, file: error.file, context: error.context, label: plan.label, deps })
    }
    return fail('error', 'the picture could not be drawn after several attempts', { label: plans[planIndex]?.label ?? input.engine.engine, deps: lastDeps })
  } finally {
    await fs.rm(cwd, { recursive: true, force: true }).catch(() => undefined)
  }
}
