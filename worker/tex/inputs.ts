// SPDX-License-Identifier: MIT
// Portions derived from shakedm100/orca-latex-preview (MIT, © 2026 Shaked M.); modified for Lumen TeX.
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import * as path from 'node:path'

export function recordedInputs(fls: string): string[] {
  let pwd = ''
  const inputs = new Set<string>()
  for (const line of fls.split(/\r?\n/)) {
    if (line.startsWith('PWD ')) pwd = line.slice(4)
    else if (line.startsWith('INPUT ')) {
      const file = line.slice(6)
      inputs.add(path.isAbsolute(file) ? path.normalize(file) : path.resolve(pwd, file))
    }
  }
  return [...inputs]
}

const inside = (file: string, dir: string) => Boolean(dir) && (file === dir || file.startsWith(dir + path.sep))

export async function inputsDigest({
  flsPath,
  projectDir,
  rootDir,
  overlayDir,
  workDir,
  workBaseDir,
  overlayBaseDir,
  outDir,
  extra = ''
}: {
  flsPath: string
  projectDir: string
  rootDir: string
  overlayDir: string
  workDir?: string
  workBaseDir?: string
  overlayBaseDir?: string
  outDir: string
  extra?: string
}): Promise<string | null> {
  const fls = await readFile(flsPath, 'utf8').catch(() => null)
  if (fls === null) return null
  const targets: Array<{ file: string; label: string }> = []
  for (const file of recordedInputs(fls)) {
    let name: string
    if (workDir && inside(file, workDir)) name = path.join(rootDir, path.relative(workDir, file))
    else if (workBaseDir && inside(file, workBaseDir)) name = path.join(projectDir, path.relative(workBaseDir, file))
    else if (inside(file, overlayDir)) name = path.join(rootDir, path.relative(overlayDir, file))
    else if (overlayBaseDir && inside(file, overlayBaseDir)) name = path.join(projectDir, path.relative(overlayBaseDir, file))
    else if (file.endsWith('.fmt')) name = path.basename(file)
    else if (inside(file, outDir)) continue
    else if (inside(file, projectDir)) name = file
    else continue
    const label = name.endsWith('.fmt') ? name : path.relative(projectDir, name).split(path.sep).join('/')
    targets.push({ file, label })
  }
  const contents = await Promise.all(targets.map((t) => readFile(t.file).catch(() => null)))
  const entries: string[] = []
  for (let i = 0; i < targets.length; i += 1) {
    const content = contents[i]
    if (content === null) continue
    entries.push(`${targets[i].label}\0${createHash('sha256').update(content).digest('hex')}`)
  }
  entries.sort()
  return createHash('sha256').update(`${extra}\n${entries.join('\n')}`).digest('hex')
}
