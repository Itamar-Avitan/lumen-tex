// SPDX-License-Identifier: MIT
// Portions derived from shakedm100/orca-latex-preview (MIT, © 2026 Shaked M.); modified for Lumen TeX.
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFile, stat } from 'node:fs/promises'
import * as path from 'node:path'
import { isInside, relativeSegments } from './paths'

const DUMP_TIMEOUT_MS = 120_000
const MAX_CAPTURE_BYTES = 24 * 1024
const MAX_DEP_DEPTH = 8
const MAX_DEP_FILES = 64
const MAX_DEP_READ_BYTES = 1024 * 1024
const SAFE_FMT_KEY_RE = /^[0-9a-f]{16}$/
const UNSAFE = /\\usepackage\s*(?:\[[^\]]*\])?\s*\{[^}]*\b(?:minted|pythontex|svg|epstopdf|currfile|standalone|subfiles|docmute|bibentry|tikzexternalize)\b/
const LOCAL_INPUT = /\\(?:input|include|usepackage|RequirePackage|documentclass|LoadClass)\s*(?:\[[^\]]*\])?\s*\{([^}]+)\}/g

export function formatJobName(key: string): string {
  if (!SAFE_FMT_KEY_RE.test(key)) {
    throw new Error(`Invalid format cache key: ${key}`)
  }
  return `ltxfmt-${key}`
}

export function safeTexInputArg(file: string): string {
  return file.startsWith('-') ? `./${file}` : file
}

export function quoteCmdArg(cmd: string, platform: NodeJS.Platform = process.platform): string {
  if (platform === 'win32') {
    return `"${cmd.replace(/"/g, '\\"')}"`
  }
  return `'${cmd.replace(/'/g, `'\\''`)}'`
}

export function buildLatexmkEngineArg(
  engine: 'pdflatex' | 'xelatex' | 'lualatex',
  engineCommand: string,
  fmtName: string,
  shellEscape: boolean,
  platform: NodeJS.Platform = process.platform
): string {
  if (!/^ltxfmt-[0-9a-f]{16}$/.test(fmtName)) {
    throw new Error(`Unsafe format name: ${fmtName}`)
  }
  const flag = `-${engine}`
  const shellOpt = shellEscape ? '-shell-escape' : '-no-shell-escape'
  return `${flag}=${quoteCmdArg(engineCommand, platform)} -fmt=${fmtName} ${shellOpt} %O %S`
}

export function runProcessWithGroupKill(
  command: string,
  args: string[],
  {
    cwd,
    env,
    signal,
    timeoutMs = DUMP_TIMEOUT_MS,
    maxOutputBytes = MAX_CAPTURE_BYTES
  }: {
    cwd: string
    env: NodeJS.ProcessEnv
    signal?: AbortSignal
    timeoutMs?: number
    maxOutputBytes?: number
  }
): Promise<{ code: number; output: string; timedOut: boolean; aborted: boolean }> {
  if (signal?.aborted) {
    return Promise.resolve({ code: -1, output: 'Aborted', timedOut: false, aborted: true })
  }
  return new Promise((resolve) => {
    let output = ''
    let settled = false
    let timedOut = false
    let aborted = false
    let killEscalationTimer: ReturnType<typeof setTimeout> | undefined

    const child = spawn(command, args, {
      cwd,
      env,
      detached: process.platform !== 'win32',
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe']
    })

    const killTree = () => {
      if (settled || child.pid == null) return
      if (process.platform === 'win32') {
        try {
          const killer = spawn('taskkill', ['/pid', String(child.pid), '/t', '/f'], { windowsHide: true, stdio: 'ignore' })
          killer.on('error', () => {
            try {
              child.kill('SIGKILL')
            } catch {
              // Ignore
            }
          })
        } catch {
          try {
            child.kill('SIGKILL')
          } catch {
            // Ignore
          }
        }
        return
      }
      try {
        process.kill(-child.pid, 'SIGTERM')
      } catch {
        try {
          child.kill('SIGTERM')
        } catch {
          // Ignore
        }
      }
      killEscalationTimer = setTimeout(() => {
        if (settled || child.pid == null) return
        try {
          process.kill(-child.pid, 'SIGKILL')
        } catch {
          try {
            child.kill('SIGKILL')
          } catch {
            // Ignore
          }
        }
      }, 250)
      killEscalationTimer.unref?.()
    }

    const collect = (chunk: Buffer) => {
      output += chunk.toString('utf8')
      if (output.length > maxOutputBytes * 2) {
        output = output.slice(-maxOutputBytes)
      }
    }
    child.stdout?.on('data', collect)
    child.stderr?.on('data', collect)

    const timer = setTimeout(() => {
      timedOut = true
      killTree()
    }, timeoutMs)
    timer.unref?.()

    const onAbort = () => {
      aborted = true
      killTree()
    }
    signal?.addEventListener('abort', onAbort, { once: true })

    const cleanup = () => {
      settled = true
      clearTimeout(timer)
      if (killEscalationTimer) clearTimeout(killEscalationTimer)
      signal?.removeEventListener('abort', onAbort)
    }

    child.on('error', (error) => {
      cleanup()
      const combined = output ? `${output}\n${error.message}` : error.message
      resolve({
        code: -1,
        output: combined.slice(-maxOutputBytes),
        timedOut: false,
        aborted
      })
    })

    child.on('close', (code) => {
      cleanup()
      resolve({
        code: code ?? -1,
        output: output.slice(-maxOutputBytes),
        timedOut: timedOut && !aborted,
        aborted
      })
    })
  })
}

export function preambleOf(text: string): string | null {
  const start = text.indexOf('\\begin{document}')
  if (start < 0) return null
  const preamble = text.slice(0, start)
  const code = preamble.replace(/(^|[^\\])%.*$/gm, '$1')
  if (!/\\documentclass/.test(code) || UNSAFE.test(code) || /\\endofdump/.test(code)) return null
  return preamble
}

export interface FormatEntry {
  key: string
  state: 'ready' | 'failed' | 'trusted'
}

export interface PreparedFormat {
  name: string
  dir: string
  entry: FormatEntry
}

export interface PreambleCache {
  prepare(params: {
    root: string
    engine: string
    tools: Record<string, string | null>
    env: NodeJS.ProcessEnv
    dir: string
    outDir: string
    overlayDir?: string
    text: string
    shellEscape?: boolean
    signal?: AbortSignal
  }): Promise<PreparedFormat | null>
  reject(root: string): void
  trust(entry: FormatEntry): void
  forget(root: string): void
}

async function resolveLocalDep(
  candidate: string,
  roots: string[]
): Promise<{ keyPath: string; content: Buffer } | null> {
  const segs = relativeSegments(candidate)
  if (!segs || segs.length === 0) return null
  const cleanRel = segs.join('/')
  for (const root of roots) {
    const abs = path.resolve(root, cleanRel)
    if (!isInside(path.resolve(root), abs)) continue
    try {
      const info = await stat(abs)
      if (!info.isFile() || info.size > MAX_DEP_READ_BYTES) continue
      const content = await readFile(abs)
      return { keyPath: cleanRel, content }
    } catch {
      // Not in this search root
    }
  }
  return null
}

function extractInputTokens(texText: string): string[] {
  const tokens: string[] = []
  const stripped = texText.replace(/(^|[^\\])%.*$/gm, '$1')
  for (const match of stripped.matchAll(LOCAL_INPUT)) {
    for (const raw of match[1].split(',')) {
      const base = raw.trim()
      if (base && !/#\d/.test(base)) tokens.push(base)
    }
  }
  return tokens
}

export function createPreambleCache(): PreambleCache {
  const formats = new Map<string, FormatEntry>()
  let available: { value: boolean; at: number } | null = null

  async function hasPackage(
    kpsewhich: string | null | undefined,
    env: NodeJS.ProcessEnv,
    cwd: string,
    signal?: AbortSignal
  ): Promise<boolean> {
    if (available && (available.value || Date.now() - available.at < 5 * 60_000)) return available.value
    let value = false
    if (kpsewhich) {
      const found = await runProcessWithGroupKill(kpsewhich, ['mylatexformat.ltx'], { cwd, env, signal, timeoutMs: 15_000 })
      value = found.code === 0 && found.output.trim().length > 0
    }
    if (!signal?.aborted) {
      available = { value, at: Date.now() }
    }
    return value
  }

  async function keyFor({
    engine,
    engineBin,
    preamble,
    shellEscape,
    dir,
    outDir,
    overlayDir,
    texInputs
  }: {
    engine: string
    engineBin: string
    preamble: string
    shellEscape: boolean
    dir: string
    outDir: string
    overlayDir?: string
    texInputs: string
  }): Promise<string> {
    const normalizedPreamble = preamble.replace(/\r\n/g, '\n')
    const hash = createHash('sha256')
      .update(engine)
      .update('\0')
      .update(normalizedPreamble)
      .update('\0')
      .update(shellEscape ? 'shell1' : 'shell0')
      .update('\0')
      .update(engineBin)
      .update('\0')
      .update(texInputs)
      .update('\0')
      .update(outDir)
      .update('\0')

    const binInfo = await stat(engineBin).catch(() => null)
    if (binInfo) {
      hash.update(`bin:${binInfo.size}:${binInfo.mtimeMs}\0`)
    }

    const searchRoots = [overlayDir, dir].filter((x): x is string => Boolean(x))
    const seenDeps = new Set<string>()
    const queue: Array<{ text: string; depth: number }> = [{ text: preamble, depth: 0 }]

    while (queue.length > 0 && seenDeps.size < MAX_DEP_FILES) {
      const { text, depth } = queue.shift()!
      if (depth >= MAX_DEP_DEPTH) continue
      for (const base of extractInputTokens(text)) {
        if (seenDeps.size >= MAX_DEP_FILES) break
        const hasExt = /\.[A-Za-z0-9]{1,8}$/.test(base)
        const candidates = hasExt ? [base] : [base, `${base}.tex`, `${base}.sty`, `${base}.cls`, `${base}.def`]
        for (const cand of candidates) {
          const resolved = await resolveLocalDep(cand, searchRoots)
          if (!resolved) continue
          if (seenDeps.has(resolved.keyPath)) break
          seenDeps.add(resolved.keyPath)
          const digest = createHash('sha256').update(resolved.content).digest('hex')
          hash.update(`dep:${resolved.keyPath}:${digest}\0`)
          queue.push({ text: resolved.content.toString('utf8'), depth: depth + 1 })
          break
        }
      }
    }

    return hash.digest('hex').slice(0, 16)
  }

  return {
    async prepare({ root, engine, tools, env, dir, outDir, overlayDir, text, shellEscape = false, signal }) {
      if (signal?.aborted) return null
      if (engine !== 'pdflatex' || !tools.pdflatex) return null
      const preamble = preambleOf(text)
      if (!preamble) return null
      if (!(await hasPackage(tools.kpsewhich, env, dir, signal))) return null
      if (signal?.aborted) return null

      const key = await keyFor({
        engine,
        engineBin: tools.pdflatex,
        preamble,
        shellEscape,
        dir,
        outDir,
        overlayDir,
        texInputs: env.TEXINPUTS ?? ''
      })
      if (signal?.aborted) return null

      const name = formatJobName(key)
      const fmtPath = path.join(outDir, `${name}.fmt`)
      const known = formats.get(root)
      if (known?.key === key) {
        if (known.state === 'failed') return null
        const fmtStat = await stat(fmtPath).catch(() => null)
        if (fmtStat?.isFile() && fmtStat.size > 0) {
          return { name, dir: outDir, entry: known }
        }
      }

      const file = safeTexInputArg(path.basename(root))
      const dumped = await runProcessWithGroupKill(
        tools.pdflatex,
        [
          '-ini',
          '-interaction=nonstopmode',
          '-halt-on-error',
          shellEscape ? '-shell-escape' : '-no-shell-escape',
          `-jobname=${name}`,
          `-output-directory=${outDir}`,
          '--',
          '&pdflatex',
          'mylatexformat.ltx',
          file
        ],
        { cwd: dir, env, signal, timeoutMs: DUMP_TIMEOUT_MS, maxOutputBytes: MAX_CAPTURE_BYTES }
      )
      if (dumped.aborted || signal?.aborted) return null

      let ok = dumped.code === 0
      if (ok) {
        try {
          const st = await stat(fmtPath)
          ok = st.isFile() && st.size > 0
        } catch {
          ok = false
        }
      }
      const entry: FormatEntry = { key, state: ok ? 'ready' : 'failed' }
      formats.set(root, entry)
      return ok ? { name, dir: outDir, entry } : null
    },
    reject(root) {
      const entry = formats.get(root)
      if (entry) entry.state = 'failed'
    },
    trust(entry) {
      entry.state = 'trusted'
    },
    forget(root) {
      formats.delete(root)
    }
  }
}
