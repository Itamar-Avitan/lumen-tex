// SPDX-License-Identifier: MIT
// Portions derived from shakedm100/orca-latex-preview (MIT, © 2026 Shaked M.); modified for Lumen TeX.
import { access, constants, readdir } from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'

const NAMES = ['latexmk', 'pdflatex', 'xelatex', 'lualatex', 'bibtex', 'biber', 'kpsewhich', 'tlmgr', 'miktex', 'mpm', 'latexdiff', 'git-latexdiff', 'git'] as const
const isWindows = process.platform === 'win32'
const isMac = process.platform === 'darwin'
const home = os.homedir()
const WINDOWS_SUFFIXES = ['.exe', '.bat', '.cmd']

export interface TexDistributionInfo {
  kind: 'none' | 'miktex' | 'tinytex' | 'mactex' | 'texlive' | 'nix' | 'system'
  bin?: string
  userWritable?: boolean
}

export interface DetectedTools {
  tools: Record<string, string | null>
  dirs: string[]
  tex: TexDistributionInfo
}

async function isExecutable(file: string): Promise<boolean> {
  try {
    await access(file, isWindows ? constants.F_OK : constants.X_OK)
    return true
  } catch {
    return false
  }
}

async function texLiveBinDirs(): Promise<string[]> {
  const roots = isWindows
    ? ['C:\\texlive', path.join(process.env.LOCALAPPDATA ?? path.join(home, 'AppData', 'Local'), 'texlive')]
    : ['/usr/local/texlive', '/opt/texlive', path.join(home, 'texlive'), path.join(home, '.local', 'texlive')]
  const dirs: string[] = []
  for (const root of roots) {
    let years: string[]
    try {
      years = (await readdir(root)).filter((name) => /^\d{4}$/.test(name)).sort().reverse()
    } catch {
      continue
    }
    for (const year of years) {
      try {
        for (const arch of await readdir(path.join(root, year, 'bin'))) dirs.push(path.join(root, year, 'bin', arch))
      } catch {
        // Ignore
      }
    }
  }
  return dirs
}

async function tinyTexBinDirs(): Promise<string[]> {
  const bases = isWindows
    ? [path.join(process.env.APPDATA ?? path.join(home, 'AppData', 'Roaming'), 'TinyTeX', 'bin')]
    : isMac
      ? [path.join(home, 'Library', 'TinyTeX', 'bin')]
      : [path.join(home, '.TinyTeX', 'bin')]
  const dirs: string[] = []
  for (const base of bases) {
    try {
      for (const arch of await readdir(base)) dirs.push(path.join(base, arch))
    } catch {
      // Ignore
    }
  }
  return dirs
}

function mikTexBinDirs(): string[] {
  if (isWindows) {
    const programFiles = process.env.ProgramFiles ?? 'C:\\Program Files'
    const local = process.env.LOCALAPPDATA ?? path.join(home, 'AppData', 'Local')
    return [path.join(programFiles, 'MiKTeX', 'miktex', 'bin', 'x64'), path.join(local, 'Programs', 'MiKTeX', 'miktex', 'bin', 'x64')]
  }
  if (isMac) return ['/Applications/MiKTeX Console.app/Contents/bin', path.join(home, 'bin')]
  return [path.join(home, 'bin')]
}

export async function searchDirs(extraDir?: string): Promise<string[]> {
  const dirs: string[] = []
  if (extraDir) dirs.push(extraDir)
  dirs.push(...(process.env.PATH ?? '').split(path.delimiter).filter(Boolean))
  if (isMac) dirs.push('/Library/TeX/texbin', '/opt/homebrew/bin', '/usr/local/bin', '/opt/local/bin')
  if (!isWindows) {
    dirs.push('/usr/bin', '/usr/local/bin', '/bin')
    dirs.push(path.join(home, '.nix-profile', 'bin'), '/run/current-system/sw/bin', '/nix/var/nix/profiles/default/bin', path.join(home, '.guix-profile', 'bin'))
  }
  dirs.push(...(await texLiveBinDirs()), ...(await tinyTexBinDirs()), ...mikTexBinDirs())
  return [...new Set(dirs)]
}

export async function detectTools(extraDir = ''): Promise<DetectedTools> {
  const dirs = await searchDirs(extraDir)
  const found: Record<string, string | null> = {}
  for (const name of NAMES) {
    found[name] = null
    search: for (const dir of dirs) {
      for (const suffix of isWindows ? WINDOWS_SUFFIXES : ['']) {
        const candidate = path.join(dir, `${name}${suffix}`)
        if (await isExecutable(candidate)) {
          found[name] = candidate
          break search
        }
      }
    }
  }
  return { tools: found, dirs, tex: await describeTex(found) }
}

async function describeTex(tools: Record<string, string | null>): Promise<TexDistributionInfo> {
  const engine = tools.pdflatex ?? tools.xelatex ?? tools.lualatex ?? tools.latexmk
  if (!engine) return { kind: 'none' }
  const where = engine.replace(/\\/g, '/')
  if (/miktex/i.test(where) || ((tools.miktex || tools.mpm) && !tools.tlmgr)) return { kind: 'miktex', bin: path.dirname(engine) }
  if (/tinytex/i.test(where)) return { kind: 'tinytex', bin: path.dirname(engine), userWritable: true }
  if (/\/Library\/TeX\//.test(where) || (isMac && /\/texlive\//.test(where))) return { kind: 'mactex', bin: path.dirname(engine), userWritable: false }
  if (/\/texlive\/\d{4}\//.test(where)) {
    let userWritable = false
    try {
      await access(path.dirname(engine), constants.W_OK)
      userWritable = true
    } catch {
      // Ignore
    }
    return { kind: 'texlive', bin: path.dirname(engine), userWritable }
  }
  if (/\/nix\/|\/\.nix-profile\/|\/run\/current-system\//.test(where)) return { kind: 'nix', bin: path.dirname(engine) }
  return { kind: 'system', bin: path.dirname(engine) }
}
