// SPDX-License-Identifier: MIT
// Portions derived from shakedm100/orca-latex-preview (MIT, © 2026 Shaked M.); modified for Lumen TeX.
import { open, readdir, readFile, realpath, stat } from 'node:fs/promises'
import * as path from 'node:path'
import { isInside, samePath } from './paths'

const SKIP_DIRS = new Set(['node_modules', 'build', 'dist', 'out', 'target', 'vendor', '__pycache__'])
const MAX_DEPTH = 6
const MAX_ENTRIES = 20000
const MAX_DOCS = 300

const DOCUMENTCLASS = /^[^%\n]*\\documentclass\b/m
const MAGIC_ROOT = /^\s*%\s*!\s*TEX\s+root\s*=\s*(.+?)\s*$/im
const MAGIC_PROGRAM = /^\s*%\s*!\s*TEX\s+(?:TS-)?program\s*=\s*([A-Za-z0-9_.-]+)\s*$/im
const LUA_PACKAGES = /^[^%\n]*\\(?:usepackage|RequirePackage)\s*(?:\[[^\]]*\])?\s*\{[^}]*\b(?:luaotfload|luacode|luatexja|luatexja-fontspec|luamplib|selnolig)\b/m
const LUA_COMMANDS = /\\directlua\b|\\luaexec\b|\\begin\s*\{luacode\*?\}/
const XE_PACKAGES = /^[^%\n]*\\(?:usepackage|RequirePackage)\s*(?:\[[^\]]*\])?\s*\{[^}]*\b(?:fontspec|unicode-math|polyglossia|xeCJK)\b/m

async function readHead(file: string, limit = 256 * 1024): Promise<string> {
  const handle = await open(file, 'r')
  try {
    const buffer = Buffer.alloc(limit)
    const { bytesRead } = await handle.read(buffer, 0, limit, 0)
    return buffer.subarray(0, bytesRead).toString('utf8')
  } finally {
    await handle.close()
  }
}

export async function isMainDocument(file: string): Promise<boolean> {
  try {
    return DOCUMENTCLASS.test(await readHead(file))
  } catch {
    return false
  }
}

export async function findDocuments(root: string, { all = false }: { all?: boolean } = {}): Promise<Array<{ path: string; rel: string }>> {
  const { docs } = await scanTex(root, all)
  return docs
}

export async function scanTex(root: string, all = true): Promise<{ docs: Array<{ path: string; rel: string }>; dirs: string[] }> {
  const dirs = new Set<string>()
  const docs: Array<{ path: string; rel: string }> = []
  let visited = 0
  const queue: Array<{ dir: string; depth: number }> = [{ dir: root, depth: 0 }]
  while (queue.length > 0 && docs.length < MAX_DOCS && visited < MAX_ENTRIES) {
    const { dir, depth } = queue.shift()!
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      continue
    }
    entries.sort((a, b) => a.name.localeCompare(b.name))
    for (const entry of entries) {
      visited += 1
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        if (depth < MAX_DEPTH && !entry.name.startsWith('.') && !SKIP_DIRS.has(entry.name)) {
          queue.push({ dir: full, depth: depth + 1 })
        }
      } else if (entry.isFile() && /\.(?:tex|ltx|latex)$/i.test(entry.name)) {
        dirs.add(dir)
        if (all || (await isMainDocument(full))) {
          docs.push({ path: full, rel: path.relative(root, full) })
        }
      }
    }
  }
  return { docs, dirs: [...dirs] }
}

export async function resolveRoot(file: string, stopAt?: string): Promise<string> {
  const realStopAt = stopAt ? await realpath(stopAt).catch(() => path.resolve(stopAt)) : null
  const realFile = await realpath(file).catch(() => path.resolve(file))
  let head = ''
  try {
    head = await readHead(realFile, 64 * 1024)
  } catch {
    return file
  }
  const magic = MAGIC_ROOT.exec(head)
  if (magic) {
    let targetSpec = magic[1].trim()
    if (
      targetSpec.length >= 2 &&
      ((targetSpec.startsWith('"') && targetSpec.endsWith('"')) ||
        (targetSpec.startsWith("'") && targetSpec.endsWith("'")))
    ) {
      targetSpec = targetSpec.slice(1, -1).trim()
    }
    if (targetSpec) {
      let candidate = path.resolve(path.dirname(file), targetSpec)
      let realTarget = await realpath(candidate).catch(() => null)
      if (!realTarget && !/\.tex$/i.test(candidate)) {
        const texCandidate = `${candidate}.tex`
        const realTexTarget = await realpath(texCandidate).catch(() => null)
        if (realTexTarget) {
          candidate = texCandidate
          realTarget = realTexTarget
        }
      }
      if (realTarget && (!realStopAt || isInside(realStopAt, realTarget))) {
        try {
          if ((await stat(realTarget)).isFile()) {
            return (stopAt ? isInside(path.resolve(stopAt), candidate) : true) ? candidate : realTarget
          }
        } catch {
          // Fall through
        }
      }
    }
  }
  if (DOCUMENTCLASS.test(head)) return file
  let dir = path.dirname(file)
  const limit = stopAt ? path.resolve(stopAt) : path.parse(dir).root
  for (;;) {
    const realDir = await realpath(dir).catch(() => path.resolve(dir))
    if (realStopAt && !isInside(realStopAt, realDir)) break
    let names: string[] = []
    try {
      names = (await readdir(realDir)).filter((name) => /\.(?:tex|ltx|latex)$/i.test(name)).sort()
    } catch {
      // Unreadable folder
    }
    const preferred = ['main.tex', 'thesis.tex', 'paper.tex', 'report.tex']
    names.sort((a, b) => (preferred.includes(b) ? 1 : 0) - (preferred.includes(a) ? 1 : 0))
    for (const name of names) {
      const candidate = path.join(dir, name)
      const realCandidate = await realpath(candidate).catch(() => null)
      if (!realCandidate || samePath(realCandidate, realFile)) continue
      if (realStopAt && !isInside(realStopAt, realCandidate)) continue
      if (await isMainDocument(realCandidate)) {
        return (stopAt ? isInside(path.resolve(stopAt), candidate) : true) ? candidate : realCandidate
      }
    }
    if ((realStopAt && samePath(realDir, realStopAt)) || samePath(dir, limit) || path.dirname(dir) === dir) break
    dir = path.dirname(dir)
  }
  return file
}

export async function chooseEngine(file: string, setting: string): Promise<'pdflatex' | 'xelatex' | 'lualatex'> {
  if (setting === 'pdflatex' || setting === 'xelatex' || setting === 'lualatex') return setting
  let text = ''
  try {
    text = await readFile(file, 'utf8')
  } catch {
    return 'pdflatex'
  }
  const magic = MAGIC_PROGRAM.exec(text)
  if (magic) {
    const name = magic[1].toLowerCase().replace(/\.exe$/, '').replace(/-dev$/, '')
    if (name.startsWith('xe')) return 'xelatex'
    if (name.startsWith('lua')) return 'lualatex'
    if (name.startsWith('pdf') || name === 'latex') return 'pdflatex'
  }
  const stripped = text.replace(/(^|[^\\])%.*$/gm, '$1')
  const preamble = stripped.split(/\\begin\s*\{document\}/)[0]
  if (LUA_PACKAGES.test(preamble) || LUA_COMMANDS.test(stripped)) return 'lualatex'
  return XE_PACKAGES.test(preamble) ? 'xelatex' : 'pdflatex'
}
