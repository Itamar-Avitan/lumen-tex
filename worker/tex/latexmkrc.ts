// SPDX-License-Identifier: MIT
// Portions derived from shakedm100/orca-latex-preview (MIT, © 2026 Shaked M.); modified for Lumen TeX.
import { existsSync } from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

const PROJECT_RC = ['latexmkrc', '.latexmkrc']
const SYSTEM_RC = [
  '/opt/local/share/latexmk/LatexMk',
  '/usr/local/share/latexmk/LatexMk',
  '/usr/local/lib/latexmk/LatexMk',
  '/etc/LatexMk',
  '/etc/latexmk/LatexMk',
  'C:\\latexmk\\LatexMk'
]

export function trustedRcFiles({
  env = process.env,
  home = os.homedir(),
  exists = existsSync
}: {
  env?: NodeJS.ProcessEnv
  home?: string
  exists?: (file: string) => boolean
} = {}): string[] {
  const config = env.XDG_CONFIG_HOME || path.join(home, '.config')
  const user = [path.join(config, 'latexmk', 'latexmkrc'), path.join(home, '.latexmkrc')]
  return [...SYSTEM_RC, ...user].filter((file) => exists(file))
}

export function latexmkRcArgs({
  dir,
  trustProjectRc,
  env,
  home,
  exists = existsSync
}: {
  dir: string
  trustProjectRc: boolean
  env?: NodeJS.ProcessEnv
  home?: string
  exists?: (file: string) => boolean
}): string[] {
  if (trustProjectRc) return []
  if (!PROJECT_RC.some((name) => exists(path.join(dir, name)))) return []
  return ['-norc', ...trustedRcFiles({ env, home, exists }).flatMap((file) => ['-r', file])]
}
