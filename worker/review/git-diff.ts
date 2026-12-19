// Git log, unified source diff, and asynchronous background git-latexdiff / latexdiff PDF diff
// across both Local and SSH workspaces. All git/latexdiff invocations use argv arrays only.
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { realpathSync } from 'node:fs'
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { PDF_CHUNK_BYTES, type GitCommitInfo, type GitDiffFile } from '../../src/protocol'
import { isInside, relativeSegments } from '../tex/paths'
import { detectTools } from '../tex/tools'
import type { CompileTransport, EngineName, WorkspaceEntry } from '../transport/index'
import { isReviewSidecarPath } from './store'

const SAFE_REV_RE = /^(WORKTREE|OVERLAY|[A-Za-z0-9._/~^-]+)$/
const POLL_WAIT_MS = 25_000
const JOB_TTL_MS = 15 * 60 * 1000
const MAX_JOBS = 16
const MAX_DIFF_BYTES = 2 * 1024 * 1024

export function validateGitRev(rev: unknown, label = 'revision'): string {
  if (typeof rev !== 'string' || !rev) {
    throw Object.assign(new Error(`invalid_params: ${label} is required`), { code: 'invalid_params' })
  }
  if (
    rev.startsWith('-') ||
    /\0|\s/.test(rev) ||
    /(?:^|[\\/])\.\.(?:[\\/]|$)/.test(rev) ||
    !SAFE_REV_RE.test(rev)
  ) {
    throw Object.assign(new Error(`invalid_params: invalid git ${label}`), { code: 'invalid_params' })
  }
  return rev
}

function runArgv(
  command: string,
  args: string[],
  {
    cwd,
    env = process.env,
    timeoutMs = 30_000,
    input,
    maxOutputBytes = 4 * 1024 * 1024
  }: {
    cwd: string
    env?: NodeJS.ProcessEnv
    timeoutMs?: number
    input?: Buffer | string
    maxOutputBytes?: number
  }
): Promise<{ code: number; stdout: Buffer; stderr: string; timedOut: boolean }> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd,
      env,
      windowsHide: true,
      stdio: [input !== undefined ? 'pipe' : 'ignore', 'pipe', 'pipe']
    })

    if (input !== undefined && child.stdin) {
      child.stdin.on('error', () => {})
      child.stdin.end(input)
    }

    const outChunks: Buffer[] = []
    let outLen = 0
    let stderr = ''
    let timedOut = false

    child.stdout?.on('data', (chunk: Buffer | string) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      if (outLen + buf.length <= maxOutputBytes) {
        outChunks.push(buf)
        outLen += buf.length
      }
    })

    child.stderr?.on('data', (chunk: Buffer | string) => {
      if (stderr.length < 32 * 1024) stderr += chunk.toString('utf8')
    })

    const timer = setTimeout(() => {
      timedOut = true
      try {
        child.kill('SIGKILL')
      } catch {
        // Ignore
      }
    }, timeoutMs)

    child.on('error', (err) => {
      clearTimeout(timer)
      reject(err)
    })

    child.on('close', (code) => {
      clearTimeout(timer)
      resolve({
        code: code ?? -1,
        stdout: Buffer.concat(outChunks, outLen),
        stderr,
        timedOut
      })
    })
  })
}

export function parseUnifiedDiff(diffText: string): GitDiffFile[] {
  const files: GitDiffFile[] = []
  let cur: GitDiffFile | null = null
  let curHunk: GitDiffFile['hunks'][number] | null = null

  for (const line of diffText.split(/\r?\n/)) {
    if (line.startsWith('diff --git ')) {
      const m = /^diff --git a\/(.*?) b\/(.*)$/.exec(line)
      const fname = m ? m[2] : line.slice(11)
      cur = { file: fname, status: 'modified', hunks: [] }
      files.push(cur)
      curHunk = null
    } else if (cur && line.startsWith('new file')) {
      cur.status = 'added'
    } else if (cur && line.startsWith('deleted file')) {
      cur.status = 'deleted'
    } else if (cur && line.startsWith('@@ ')) {
      const hm = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/.exec(line)
      if (hm) {
        curHunk = {
          header: line,
          oldStart: Number(hm[1]),
          oldLines: Number(hm[2] ?? 1),
          newStart: Number(hm[3]),
          newLines: Number(hm[4] ?? 1),
          lines: []
        }
        cur.hunks.push(curHunk)
      }
    } else if (
      curHunk &&
      (line.startsWith('+') ||
        line.startsWith('-') ||
        line.startsWith(' ') ||
        line === '\\ No newline at end of file')
    ) {
      curHunk.lines.push(line)
    }
  }
  return files
}

async function canonicalRealpath(target: string): Promise<string> {
  const normalized = path.resolve(target)
  const nativeReal = (p: string): string | null => {
    try {
      return typeof realpathSync.native === 'function' ? realpathSync.native(p) : realpathSync(p)
    } catch {
      return null
    }
  }
  const direct = nativeReal(normalized)
  if (direct) return direct

  const parts: string[] = []
  let cur = normalized
  while (true) {
    const resolved = nativeReal(cur)
    if (resolved) return parts.length ? path.join(resolved, ...parts.reverse()) : resolved
    const parent = path.dirname(cur)
    const base = path.basename(cur)
    if (!parent || parent === cur) return normalized
    parts.push(base)
    cur = parent
  }
}

async function resolveLocalOverlayRel(
  realRoot: string,
  projectDir: string,
  rawFile: string
): Promise<string | null> {
  if (!rawFile || rawFile.includes('\0')) return null
  const candidate = path.isAbsolute(rawFile) ? path.normalize(rawFile) : path.resolve(realRoot, rawFile)
  const canonRoot = await canonicalRealpath(realRoot)
  const canonFile = await canonicalRealpath(candidate)

  const checkRel = (base: string, target: string): string | null => {
    const rel = path.relative(base, target)
    if (rel && rel !== '.' && !rel.startsWith('..') && !path.isAbsolute(rel)) {
      return rel.split(path.sep).join('/')
    }
    if (process.platform === 'darwin' || process.platform === 'win32') {
      const baseClean = base.endsWith(path.sep) ? base : base + path.sep
      if (target.toLowerCase().startsWith(baseClean.toLowerCase())) {
        const sub = target.slice(baseClean.length)
        if (sub && !sub.startsWith('..') && !path.isAbsolute(sub)) {
          return sub.split(path.sep).join('/')
        }
      }
    }
    return null
  }

  return (
    checkRel(canonRoot, canonFile) ??
    checkRel(realRoot, candidate) ??
    checkRel(path.resolve(projectDir), candidate)
  )
}

function encodeRemoteOverlays(
  projectDir: string,
  overlays: Map<string, string> | undefined
): Array<{ rel: string; contentB64: string }> {
  const encoded: Array<{ rel: string; contentB64: string }> = []
  if (!overlays || overlays.size === 0) return encoded
  const normRoot = path.posix.normalize(String(projectDir).replace(/\\/g, '/')).replace(/\/+$/, '') || '/'
  for (const [file, text] of overlays) {
    const cleanFile = path.posix.normalize(String(file).replace(/\\/g, '/'))
    const rel = path.posix.isAbsolute(cleanFile) ? path.posix.relative(normRoot, cleanFile) : cleanFile
    if (!rel || rel === '.' || rel.startsWith('..') || path.posix.isAbsolute(rel)) continue
    encoded.push({
      rel,
      contentB64: Buffer.from(String(text), 'utf8').toString('base64')
    })
  }
  return encoded
}

async function resolveLocalGitBin(extraDir = ''): Promise<string> {
  const tools = await detectTools(extraDir).catch(() => null)
  return tools?.tools.git || 'git'
}

export async function gitLog({
  projectDir,
  transport,
  workspace,
  limit = 30
}: {
  projectDir: string
  transport: CompileTransport
  workspace?: WorkspaceEntry | null
  limit?: number
}): Promise<{ isGitRepo: boolean; branch: string | null; head: string | null; commits: GitCommitInfo[] }> {
  const safeLimit = Math.max(1, Math.min(100, Math.floor(Number(limit) || 30)))
  if (transport.kind === 'ssh' && transport.execHelper) {
    const res = await transport.execHelper<{
      isGitRepo: boolean
      branch: string | null
      head: string | null
      commits: GitCommitInfo[]
    }>('git_log', { workspaceRoot: projectDir, limit: safeLimit }, { workspace })
    return {
      isGitRepo: Boolean(res.isGitRepo),
      branch: res.branch ?? null,
      head: res.head ?? null,
      commits: Array.isArray(res.commits) ? res.commits : []
    }
  }

  const realRoot = await fs.realpath(projectDir).catch(() => null)
  if (!realRoot) return { isGitRepo: false, branch: null, head: null, commits: [] }
  const git = await resolveLocalGitBin()
  const chk = await runArgv(git, ['-C', realRoot, 'rev-parse', '--is-inside-work-tree'], {
    cwd: realRoot,
    timeoutMs: 10_000
  }).catch(() => null)
  if (!chk || chk.code !== 0 || chk.stdout.toString('utf8').trim() !== 'true') {
    return { isGitRepo: false, branch: null, head: null, commits: [] }
  }

  const [br, hd, lg] = await Promise.all([
    runArgv(git, ['-C', realRoot, 'branch', '--show-current'], { cwd: realRoot, timeoutMs: 10_000 }),
    runArgv(git, ['-C', realRoot, 'rev-parse', 'HEAD'], { cwd: realRoot, timeoutMs: 10_000 }),
    runArgv(
      git,
      ['-C', realRoot, 'log', `-n${safeLimit}`, '--format=%H%x1f%h%x1f%s%x1f%an%x1f%aI%x1f%D%x1e'],
      { cwd: realRoot, timeoutMs: 15_000 }
    )
  ])

  const commits: GitCommitInfo[] = []
  for (const rec of lg.stdout.toString('utf8').split('\x1e')) {
    const trimmed = rec.trim()
    if (!trimmed) continue
    const parts = trimmed.split('\x1f')
    if (parts.length < 5) continue
    const refs = (parts[5] ?? '')
      .split(',')
      .map((r) => r.trim())
      .filter(Boolean)
    commits.push({
      hash: parts[0],
      shortHash: parts[1],
      subject: parts[2],
      author: parts[3],
      date: parts[4],
      refs
    })
  }

  return {
    isGitRepo: true,
    branch: br.code === 0 ? br.stdout.toString('utf8').trim() || null : null,
    head: hd.code === 0 ? hd.stdout.toString('utf8').trim() || null : null,
    commits
  }
}

export async function gitDiff({
  projectDir,
  transport,
  workspace,
  baseRev,
  targetRev,
  file,
  overlays
}: {
  projectDir: string
  transport: CompileTransport
  workspace?: WorkspaceEntry | null
  baseRev: string
  targetRev: string
  file?: string
  overlays?: Map<string, string>
}): Promise<{ isGitRepo: boolean; baseRev: string; targetRev: string; files: GitDiffFile[] }> {
  const safeBase = validateGitRev(baseRev || 'HEAD', 'baseRev')
  const safeTarget = validateGitRev(targetRev || 'WORKTREE', 'targetRev')

  let safeFile: string | undefined
  if (file !== undefined && file !== '') {
    const segs = relativeSegments(file)
    if (!segs || segs.length === 0) {
      throw Object.assign(new Error('invalid_params: file must be a relative path inside the workspace'), {
        code: 'invalid_params'
      })
    }
    safeFile = segs.join('/')
  }

  if (transport.kind === 'ssh' && transport.execHelper) {
    const encodedOverlays = safeTarget === 'OVERLAY' ? encodeRemoteOverlays(projectDir, overlays) : []
    const res = await transport.execHelper<{
      isGitRepo: boolean
      baseRev: string
      targetRev: string
      files: GitDiffFile[]
    }>(
      'git_diff',
      {
        workspaceRoot: projectDir,
        baseRev: safeBase,
        targetRev: safeTarget,
        ...(safeFile ? { file: safeFile } : {}),
        ...(safeTarget === 'OVERLAY' && encodedOverlays.length > 0 ? { overlays: encodedOverlays } : {})
      },
      { workspace }
    )
    return {
      isGitRepo: Boolean(res.isGitRepo),
      baseRev: res.baseRev ?? safeBase,
      targetRev: res.targetRev ?? safeTarget,
      files: Array.isArray(res.files) ? res.files : []
    }
  }

  const realRoot = await canonicalRealpath(projectDir).catch(() => null)
  if (!realRoot) return { isGitRepo: false, baseRev: safeBase, targetRev: safeTarget, files: [] }
  if (safeFile) {
    const cand = path.resolve(realRoot, safeFile)
    if (!isInside(realRoot, cand)) {
      throw Object.assign(new Error('not_permitted: file escapes workspace root'), { code: 'not_permitted' })
    }
  }

  const git = await resolveLocalGitBin()
  const chk = await runArgv(git, ['-C', realRoot, 'rev-parse', '--is-inside-work-tree'], {
    cwd: realRoot,
    timeoutMs: 10_000
  }).catch(() => null)
  if (!chk || chk.code !== 0 || chk.stdout.toString('utf8').trim() !== 'true') {
    return { isGitRepo: false, baseRev: safeBase, targetRev: safeTarget, files: [] }
  }

  // If comparing against OVERLAY and unsaved overlays exist locally, stage a temporary git worktree/copy or diff overlays cleanly.
  if (safeTarget === 'OVERLAY' && overlays && overlays.size > 0) {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'lumen-git-overlay-'))
    try {
      const baseIsWorktree = safeBase === 'WORKTREE' || safeBase === 'OVERLAY'
      const parsed = baseIsWorktree
        ? []
        : parseUnifiedDiff(
            (
              await runArgv(
                git,
                ['-C', realRoot, '-c', 'core.quotepath=false', 'diff', '--no-color', '-U3', safeBase, ...(safeFile ? ['--', safeFile] : [])],
                {
                  cwd: realRoot,
                  timeoutMs: 30_000,
                  maxOutputBytes: MAX_DIFF_BYTES
                }
              )
            ).stdout.toString('utf8')
          )
      // Also compute diffs for overlaid files that differ from baseRev.
      const seen = new Set(parsed.map((f) => f.file))
      for (const [absFile, overlayText] of overlays) {
        const rel = await resolveLocalOverlayRel(realRoot, projectDir, absFile)
        if (!rel) continue
        if (safeFile && rel !== safeFile) continue
        let oldBuf: Buffer = Buffer.alloc(0)
        let existedInBase = false
        if (baseIsWorktree) {
          const disk = await fs.readFile(path.join(realRoot, ...rel.split('/'))).catch(() => null)
          if (disk) {
            oldBuf = disk
            existedInBase = true
          }
        } else {
          const oldRes = await runArgv(git, ['-C', realRoot, 'show', `${safeBase}:${rel}`], {
            cwd: realRoot,
            timeoutMs: 10_000
          }).catch(() => null)
          if (oldRes && oldRes.code === 0) {
            oldBuf = oldRes.stdout
            existedInBase = true
          }
        }
        const oldPath = path.join(tmpDir, 'old.tex')
        const newPath = path.join(tmpDir, 'new.tex')
        await fs.writeFile(oldPath, oldBuf)
        await fs.writeFile(newPath, overlayText, 'utf8')
        const diffRes = await runArgv(git, ['-c', 'core.quotepath=false', 'diff', '--no-index', '--no-color', '-U3', '--', oldPath, newPath], {
          cwd: tmpDir,
          timeoutMs: 10_000,
          maxOutputBytes: MAX_DIFF_BYTES
        }).catch(() => null)
        if (diffRes && diffRes.stdout.length > 0) {
          const overlayParsed = parseUnifiedDiff(diffRes.stdout.toString('utf8'))
          if (overlayParsed[0]) {
            overlayParsed[0].file = rel
            overlayParsed[0].status = existedInBase ? 'modified' : 'added'
            if (seen.has(rel)) {
              const idx = parsed.findIndex((f) => f.file === rel)
              if (idx >= 0) parsed[idx] = overlayParsed[0]
            } else {
              parsed.push(overlayParsed[0])
              seen.add(rel)
            }
          }
        } else if (seen.has(rel)) {
          const idx = parsed.findIndex((f) => f.file === rel)
          if (idx >= 0) parsed.splice(idx, 1)
          seen.delete(rel)
        }
      }
      return { isGitRepo: true, baseRev: safeBase, targetRev: safeTarget, files: parsed }
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {})
    }
  }

  const args = ['-C', realRoot, '-c', 'core.quotepath=false', 'diff', '--no-color', '-U3']
  if (safeTarget === 'WORKTREE' || safeTarget === 'OVERLAY') {
    if (safeBase !== 'WORKTREE' && safeBase !== 'OVERLAY') args.push(safeBase)
  } else {
    args.push(safeBase, safeTarget)
  }
  if (safeFile) args.push('--', safeFile)

  const res = await runArgv(git, args, { cwd: realRoot, timeoutMs: 30_000, maxOutputBytes: MAX_DIFF_BYTES })
  return {
    isGitRepo: true,
    baseRev: safeBase,
    targetRev: safeTarget,
    files: parseUnifiedDiff(res.stdout.toString('utf8'))
  }
}

async function detectBibAndEngineFlags(mainPath: string, tools: Record<string, string | null>): Promise<{ useBiber: boolean; useBibtex: boolean }> {
  const mainText = await fs.readFile(mainPath, 'utf8').catch(() => '')
  const mainDir = path.dirname(mainPath)
  const usesBiblatex = /\\(?:usepackage|RequirePackage)\s*(?:\[[^\]]*\])?\s*\{[^}]*\bbiblatex\b/.test(mainText) || /\\addbibresource\b/.test(mainText)
  if (usesBiblatex && tools.biber) return { useBiber: true, useBibtex: false }
  const usesBibtex = /\\bibliography\s*\{/.test(mainText)
  if (usesBibtex && tools.bibtex) return { useBiber: false, useBibtex: true }
  const hasRefBib = await fs.stat(path.join(mainDir, 'references.bib')).then((s) => s.isFile(), () => false)
  if (hasRefBib && tools.bibtex) return { useBiber: false, useBibtex: true }
  return { useBiber: false, useBibtex: false }
}

async function runLocalLatexDiffPdf({
  projectDir,
  mainFile,
  baseRev,
  targetRev,
  engine,
  overlays,
  extraTexBinDir,
  signal
}: {
  projectDir: string
  mainFile: string
  baseRev: string
  targetRev: string
  engine: EngineName
  overlays: Map<string, string>
  extraTexBinDir?: string
  signal?: AbortSignal
}): Promise<Buffer> {
  const realRoot = await canonicalRealpath(projectDir)
  const mainReal = await canonicalRealpath(mainFile)
  if (!isInside(realRoot, mainReal)) {
    throw new Error('Main .tex file is outside workspace root.')
  }
  const mainRel = path.relative(realRoot, mainReal).split(path.sep).join('/')
  const toolInfo = await detectTools(extraTexBinDir)
  const tools = toolInfo.tools
  const git = tools.git || 'git'
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PATH: [...toolInfo.dirs, process.env.PATH ?? ''].join(path.delimiter),
    openout_any: 'p',
    openin_any: 'p',
    shell_escape: 'f'
  }

  const chk = await runArgv(git, ['-C', realRoot, 'rev-parse', '--is-inside-work-tree'], { cwd: realRoot, env, timeoutMs: 10_000 })
  if (chk.code !== 0 || chk.stdout.toString('utf8').trim() !== 'true') {
    throw new Error('This project is not a Git repository.')
  }

  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'lumen-latexdiff-'))
  try {
    const outPdf = path.join(tmpDir, 'diff.pdf')
    const bibFlags = await detectBibAndEngineFlags(mainReal, tools)

    if (tools['git-latexdiff'] && targetRev !== 'OVERLAY' && baseRev !== 'OVERLAY') {
      const cmdArgs = [
        '--no-view',
        '--main',
        mainRel,
        '--latexopt',
        '-interaction=nonstopmode -no-shell-escape',
        '-o',
        outPdf
      ]
      if (engine === 'xelatex') cmdArgs.push('--xelatex')
      else if (engine === 'lualatex') cmdArgs.push('--lualatex')
      if (bibFlags.useBiber) cmdArgs.push('--biber')
      else if (bibFlags.useBibtex) cmdArgs.push('--bibtex')
      cmdArgs.push(baseRev)
      cmdArgs.push(targetRev === 'WORKTREE' ? '--' : targetRev)

      const res = await runArgv(tools['git-latexdiff'], cmdArgs, {
        cwd: realRoot,
        env,
        timeoutMs: 180_000,
        maxOutputBytes: 512 * 1024
      })
      if (res.code === 0) {
        const pdfBuf = await fs.readFile(outPdf).catch(() => null)
        if (pdfBuf && pdfBuf.length > 0) return pdfBuf
      }
      // If git-latexdiff failed and latexdiff isn't available, report the error clearly.
      if (!tools.latexdiff) {
        const detail = (res.stderr || res.stdout.toString('utf8')).trim().slice(-400)
        throw new Error(`git-latexdiff failed${detail ? `: ${detail}` : ''}`)
      }
    }

    if (signal?.aborted) throw new Error('Visual diff cancelled.')
    if (!tools.latexdiff) {
      throw new Error('Neither git-latexdiff nor latexdiff is installed on this machine.')
    }

    const baseDir = path.join(tmpDir, 'base')
    const newDir = path.join(tmpDir, 'new')
    await fs.mkdir(baseDir, { recursive: true })
    await fs.mkdir(newDir, { recursive: true })

    if (baseRev === 'WORKTREE' || baseRev === 'OVERLAY') {
      await fs.cp(realRoot, baseDir, {
        recursive: true,
        filter: (src) => {
          const base = path.basename(src)
          const rel = path.relative(realRoot, src).split(path.sep).join('/')
          return (
            base !== '.git' &&
            base !== 'node_modules' &&
            base !== '.lumen' &&
            base !== '.lumen-review' &&
            !isReviewSidecarPath(rel)
          )
        }
      })
    } else {
      const arch = await runArgv(git, ['-C', realRoot, 'archive', baseRev], {
        cwd: realRoot,
        env,
        timeoutMs: 30_000,
        maxOutputBytes: 128 * 1024 * 1024
      })
      if (arch.code !== 0) {
        throw new Error(`git archive ${baseRev} failed: ${arch.stderr.trim().slice(0, 300)}`)
      }
      const untar = await runArgv('tar', ['-x', '-C', baseDir], {
        cwd: tmpDir,
        env,
        input: arch.stdout,
        timeoutMs: 30_000
      })
      if (untar.code !== 0) throw new Error(`tar extract base failed: ${untar.stderr.trim().slice(0, 300)}`)
    }

    if (targetRev === 'WORKTREE' || targetRev === 'OVERLAY') {
      await fs.cp(realRoot, newDir, {
        recursive: true,
        filter: (src) => {
          const base = path.basename(src)
          const rel = path.relative(realRoot, src).split(path.sep).join('/')
          return (
            base !== '.git' &&
            base !== 'node_modules' &&
            base !== '.lumen' &&
            base !== '.lumen-review' &&
            !isReviewSidecarPath(rel)
          )
        }
      })
      if (targetRev === 'OVERLAY') {
        for (const [absFile, text] of overlays) {
          const rel = await resolveLocalOverlayRel(realRoot, projectDir, absFile)
          if (!rel) continue
          const dst = path.resolve(newDir, rel)
          if (!isInside(newDir, dst)) continue
          await fs.mkdir(path.dirname(dst), { recursive: true })
          await fs.writeFile(dst, text, 'utf8')
        }
      }
    } else {
      const arch2 = await runArgv(git, ['-C', realRoot, 'archive', targetRev], {
        cwd: realRoot,
        env,
        timeoutMs: 30_000,
        maxOutputBytes: 128 * 1024 * 1024
      })
      if (arch2.code !== 0) {
        throw new Error(`git archive ${targetRev} failed: ${arch2.stderr.trim().slice(0, 300)}`)
      }
      const untar2 = await runArgv('tar', ['-x', '-C', newDir], {
        cwd: tmpDir,
        env,
        input: arch2.stdout,
        timeoutMs: 30_000
      })
      if (untar2.code !== 0) throw new Error(`tar extract target failed: ${untar2.stderr.trim().slice(0, 300)}`)
    }

    const oldMain = path.join(baseDir, ...mainRel.split('/'))
    const newMain = path.join(newDir, ...mainRel.split('/'))
    const oldExists = await fs.stat(oldMain).then((s) => s.isFile(), () => false)
    const newExists = await fs.stat(newMain).then((s) => s.isFile(), () => false)
    if (!oldExists || !newExists) {
      throw new Error(`Main file ${mainRel} does not exist in one of the selected revisions.`)
    }

    let oldSrc = oldMain
    let newSrc = newMain
    if (tools.latexpand) {
      const expOld = path.join(tmpDir, 'old_flat.tex')
      const expNew = path.join(tmpDir, 'new_flat.tex')
      const [r1, r2] = await Promise.all([
        runArgv(tools.latexpand, [path.basename(oldMain)], { cwd: path.dirname(oldMain), env, timeoutMs: 30_000, maxOutputBytes: 16 * 1024 * 1024 }),
        runArgv(tools.latexpand, [path.basename(newMain)], { cwd: path.dirname(newMain), env, timeoutMs: 30_000, maxOutputBytes: 16 * 1024 * 1024 })
      ])
      if (r1.code === 0 && r2.code === 0 && r1.stdout.length > 0 && r2.stdout.length > 0) {
        await fs.writeFile(expOld, r1.stdout)
        await fs.writeFile(expNew, r2.stdout)
        oldSrc = expOld
        newSrc = expNew
      }
    }

    const newMainDir = path.dirname(newMain)
    const diffTexName = '_lumen_diff.tex'
    const diffTexPath = path.join(newMainDir, diffTexName)
    const ld = await runArgv(tools.latexdiff, [oldSrc, newSrc], {
      cwd: newMainDir,
      env,
      timeoutMs: 60_000,
      maxOutputBytes: 16 * 1024 * 1024
    })
    if (ld.code !== 0 || ld.stdout.length === 0) {
      throw new Error(`latexdiff failed: ${ld.stderr.trim().slice(0, 400)}`)
    }
    await fs.writeFile(diffTexPath, ld.stdout)

    const engCmd = tools[engine] || tools.pdflatex
    if (!engCmd) throw new Error(`${engine} is not installed.`)

    const engArgs = ['-interaction=nonstopmode', '-no-shell-escape', diffTexName]
    await runArgv(engCmd, engArgs, { cwd: newMainDir, env, timeoutMs: 90_000 })
    if (bibFlags.useBiber && tools.biber) {
      await runArgv(tools.biber, ['_lumen_diff'], { cwd: newMainDir, env, timeoutMs: 30_000 })
    } else if (bibFlags.useBibtex && tools.bibtex) {
      await runArgv(tools.bibtex, ['_lumen_diff'], { cwd: newMainDir, env, timeoutMs: 30_000 })
    }
    await runArgv(engCmd, engArgs, { cwd: newMainDir, env, timeoutMs: 90_000 })
    await runArgv(engCmd, engArgs, { cwd: newMainDir, env, timeoutMs: 90_000 })

    const pdfPath = path.join(newMainDir, '_lumen_diff.pdf')
    const pdfBuf = await fs.readFile(pdfPath).catch(() => null)
    if (!pdfBuf || pdfBuf.length === 0) {
      throw new Error('Diff PDF compilation produced no output.')
    }
    return pdfBuf
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {})
  }
}

interface DiffJob {
  id: string
  rev: number
  baseRev: string
  targetRev: string
  status: 'running' | 'ready' | 'failed'
  pdfBytes: Buffer | null
  message?: string
  createdAt: number
  updatedAt: number
  waiters: Array<() => void>
}

export class DiffJobManager {
  private readonly jobs = new Map<string, DiffJob>()
  private diffRev = 0

  private prune(): void {
    const now = Date.now()
    for (const [id, job] of this.jobs) {
      if (job.status !== 'running' && now - job.updatedAt > JOB_TTL_MS) {
        this.jobs.delete(id)
      }
    }
    while (this.jobs.size >= MAX_JOBS) {
      const oldest = this.jobs.keys().next().value
      if (!oldest) break
      this.jobs.delete(oldest)
    }
  }

  private notify(job: DiffJob): void {
    job.updatedAt = Date.now()
    const list = job.waiters.splice(0)
    for (const resolve of list) resolve()
  }

  start({
    projectDir,
    mainFile,
    engine,
    transport,
    workspace,
    baseRev,
    targetRev,
    overlays,
    extraTexBinDir
  }: {
    projectDir: string
    mainFile: string
    engine: EngineName
    transport: CompileTransport
    workspace?: WorkspaceEntry | null
    baseRev: string
    targetRev: string
    overlays: Map<string, string>
    extraTexBinDir?: string
  }): { jobId: string } {
    const safeBase = validateGitRev(baseRev || 'HEAD~1', 'baseRev')
    const safeTarget = validateGitRev(targetRev || 'WORKTREE', 'targetRev')
    this.prune()

    const id = randomUUID()
    const rev = ++this.diffRev
    const job: DiffJob = {
      id,
      rev,
      baseRev: safeBase,
      targetRev: safeTarget,
      status: 'running',
      pdfBytes: null,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      waiters: []
    }
    this.jobs.set(id, job)

    void (async () => {
      try {
        let pdfBytes: Buffer
        if (transport.kind === 'ssh' && transport.execHelper) {
          const mainRel = path.posix.relative(
            path.posix.normalize(projectDir),
            path.posix.normalize(mainFile)
          )
          const encodedOverlays = encodeRemoteOverlays(projectDir, overlays)
          const res = await transport.execHelper<{ ok: boolean; error?: string; pdfB64?: string }>(
            'git_latexdiff',
            {
              workspaceRoot: projectDir,
              mainTexRel: mainRel,
              baseRev: safeBase,
              targetRev: safeTarget,
              engine,
              overlays: encodedOverlays
            },
            { timeoutMs: 240_000, workspace }
          )
          if (!res.ok || !res.pdfB64) {
            throw new Error(res.error || 'Remote git-latexdiff failed')
          }
          pdfBytes = Buffer.from(res.pdfB64, 'base64')
        } else {
          pdfBytes = await runLocalLatexDiffPdf({
            projectDir,
            mainFile,
            baseRev: safeBase,
            targetRev: safeTarget,
            engine,
            overlays,
            extraTexBinDir
          })
        }

        if (!pdfBytes.length) throw new Error('Generated diff PDF is empty.')
        job.pdfBytes = pdfBytes
        job.status = 'ready'
      } catch (err) {
        job.status = 'failed'
        job.message = err instanceof Error ? err.message : String(err)
      } finally {
        this.notify(job)
      }
    })()

    return { jobId: id }
  }

  async poll(
    jobId: string,
    signal?: AbortSignal
  ): Promise<{
    status: 'running' | 'ready' | 'failed'
    rev?: number
    chunks?: number
    pdfSize?: number
    message?: string
    baseRev?: string
    targetRev?: string
  }> {
    const job = this.jobs.get(jobId)
    if (!job) {
      throw Object.assign(new Error('invalid_params: unknown or expired diff job'), { code: 'invalid_params' })
    }
    if (job.status === 'running') {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(done, POLL_WAIT_MS)
        function done() {
          clearTimeout(timer)
          signal?.removeEventListener('abort', done)
          resolve()
        }
        job.waiters.push(done)
        signal?.addEventListener('abort', done, { once: true })
      })
    }
    if (job.status === 'ready' && job.pdfBytes) {
      return {
        status: 'ready',
        rev: job.rev,
        chunks: Math.ceil(job.pdfBytes.length / PDF_CHUNK_BYTES),
        pdfSize: job.pdfBytes.length,
        baseRev: job.baseRev,
        targetRev: job.targetRev
      }
    }
    if (job.status === 'failed') {
      return {
        status: 'failed',
        message: job.message ?? 'Visual diff failed.',
        baseRev: job.baseRev,
        targetRev: job.targetRev
      }
    }
    return { status: 'running', baseRev: job.baseRev, targetRev: job.targetRev }
  }

  chunk(jobId: string, index: number): { index: number; total: number; data: string } {
    const job = this.jobs.get(jobId)
    if (!job || job.status !== 'ready' || !job.pdfBytes) {
      throw Object.assign(new Error('invalid_params: diff PDF not ready'), { code: 'invalid_params' })
    }
    const total = Math.ceil(job.pdfBytes.length / PDF_CHUNK_BYTES)
    if (!Number.isInteger(index) || index < 0 || index >= total) {
      throw Object.assign(new Error('invalid_params: diff chunk index out of range'), { code: 'invalid_params' })
    }
    const start = index * PDF_CHUNK_BYTES
    return {
      index,
      total,
      data: job.pdfBytes.subarray(start, start + PDF_CHUNK_BYTES).toString('base64')
    }
  }
}
