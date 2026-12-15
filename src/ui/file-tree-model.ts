// Pure model helpers for Lumen TeX's Project Files Explorer:
// Folders tree building, Categories + Custom Groups partitioning, Hidden path filtering, and drag-drop target validation.
import type { CustomFileGroup, FileCategory, ProjectFileEntry } from '../protocol'

export interface FolderTreeNode {
  rel: string
  name: string
  folders: FolderTreeNode[]
  files: ProjectFileEntry[]
  fileCount: number
}

export interface HiddenRuleSummary {
  path: string
  kind: 'dir' | 'file'
  files: ProjectFileEntry[]
}

export interface CategorizedPartition {
  customGroups: Array<{ group: CustomFileGroup; files: ProjectFileEntry[] }>
  categories: Record<FileCategory, ProjectFileEntry[]>
  hiddenRules: HiddenRuleSummary[]
  hiddenMatchFiles: ProjectFileEntry[]
}

export function normalizeTreeRel(raw: string): string {
  return raw
    .replace(/\\/g, '/')
    .replace(/^(?:\.\/)+/, '')
    .replace(/^\/+|\/+$/g, '')
    .replace(/\/+/g, '/')
}

export function parentFolderOf(rel: string): string {
  const clean = normalizeTreeRel(rel)
  const idx = clean.lastIndexOf('/')
  return idx < 0 ? '' : clean.slice(0, idx)
}

export function baseNameOf(rel: string): string {
  const clean = normalizeTreeRel(rel)
  const idx = clean.lastIndexOf('/')
  return idx < 0 ? clean : clean.slice(idx + 1)
}

export function matchesPathRule(rel: string, rulePath: string): boolean {
  const cleanRel = normalizeTreeRel(rel)
  const cleanRule = normalizeTreeRel(rulePath)
  if (!cleanRel || !cleanRule) return false
  return cleanRel === cleanRule || cleanRel.startsWith(`${cleanRule}/`)
}

export function isPathHidden(rel: string, hiddenPaths: ReadonlyArray<string>): boolean {
  return hiddenPaths.some((hp) => matchesPathRule(rel, hp))
}

export function computeDropMoveTarget(
  fromRel: string,
  targetFolderRel: string
): { ok: true; toRel: string } | { ok: false; reason: string } {
  const cleanFrom = normalizeTreeRel(fromRel)
  const cleanFolder = normalizeTreeRel(targetFolderRel)
  if (!cleanFrom) return { ok: false, reason: 'Invalid source path' }
  const name = baseNameOf(cleanFrom)
  const toRel = cleanFolder ? `${cleanFolder}/${name}` : name
  if (toRel === cleanFrom) return { ok: false, reason: 'Already in that folder' }
  if (cleanFolder && (cleanFolder === cleanFrom || cleanFolder.startsWith(`${cleanFrom}/`))) {
    return { ok: false, reason: 'Cannot move a folder inside itself' }
  }
  return { ok: true, toRel }
}

export function collectHiddenSummaries(
  files: ReadonlyArray<ProjectFileEntry>,
  dirs: ReadonlyArray<string>,
  hiddenPaths: ReadonlyArray<string>
): HiddenRuleSummary[] {
  const dirSet = new Set(dirs.map(normalizeTreeRel).filter(Boolean))
  const fileSet = new Set(files.map((f) => normalizeTreeRel(f.rel)))
  const out: HiddenRuleSummary[] = []
  for (const rawHp of hiddenPaths) {
    const hp = normalizeTreeRel(rawHp)
    if (!hp) continue
    const matched = files.filter((f) => matchesPathRule(f.rel, hp))
    const isDir = dirSet.has(hp) || (!fileSet.has(hp) && matched.some((f) => f.rel !== hp))
    out.push({
      path: hp,
      kind: isDir ? 'dir' : 'file',
      files: matched
    })
  }
  return out
}

export function buildFolderTree(
  files: ReadonlyArray<ProjectFileEntry>,
  dirs: ReadonlyArray<string>,
  hiddenPaths: ReadonlyArray<string>,
  query = ''
): {
  root: FolderTreeNode
  hiddenRules: HiddenRuleSummary[]
  hiddenMatchFiles: ProjectFileEntry[]
} {
  const q = query.trim().toLowerCase()
  const hiddenRules = collectHiddenSummaries(files, dirs, hiddenPaths)
  const visibleFiles: ProjectFileEntry[] = []
  const hiddenMatchFiles: ProjectFileEntry[] = []

  for (const f of files) {
    const fName = f.name || baseNameOf(f.rel)
    const matchesQ = !q || f.rel.toLowerCase().includes(q) || fName.toLowerCase().includes(q)
    if (!matchesQ) continue
    if (isPathHidden(f.rel, hiddenPaths)) {
      if (q) hiddenMatchFiles.push(f)
    } else {
      visibleFiles.push(f)
    }
  }

  const root: FolderTreeNode = { rel: '', name: '', folders: [], files: [], fileCount: 0 }
  const nodeMap = new Map<string, FolderTreeNode>([['', root]])

  const ensureFolder = (relDir: string): FolderTreeNode => {
    const clean = normalizeTreeRel(relDir)
    if (!clean) return root
    const existing = nodeMap.get(clean)
    if (existing) return existing
    const parent = ensureFolder(parentFolderOf(clean))
    const node: FolderTreeNode = {
      rel: clean,
      name: baseNameOf(clean),
      folders: [],
      files: [],
      fileCount: 0
    }
    parent.folders.push(node)
    nodeMap.set(clean, node)
    return node
  }

  // Include explicit directories (so empty folders appear in Folders view when not filtering)
  for (const rawDir of dirs) {
    const cleanDir = normalizeTreeRel(rawDir)
    if (!cleanDir || isPathHidden(cleanDir, hiddenPaths)) continue
    if (q && !cleanDir.toLowerCase().includes(q)) continue
    ensureFolder(cleanDir)
  }

  for (const file of visibleFiles) {
    const parent = ensureFolder(parentFolderOf(file.rel))
    parent.files.push(file)
  }

  const sortAndCount = (node: FolderTreeNode): number => {
    node.folders.sort((a, b) => a.name.localeCompare(b.name))
    node.files.sort((a, b) => (a.name || baseNameOf(a.rel)).localeCompare(b.name || baseNameOf(b.rel)))
    let total = node.files.length
    for (const child of node.folders) {
      total += sortAndCount(child)
    }
    node.fileCount = total
    return total
  }
  sortAndCount(root)

  return { root, hiddenRules, hiddenMatchFiles }
}

export function buildCategorizedView(
  files: ReadonlyArray<ProjectFileEntry>,
  dirs: ReadonlyArray<string>,
  customGroups: ReadonlyArray<CustomFileGroup>,
  hiddenPaths: ReadonlyArray<string>,
  query = ''
): CategorizedPartition {
  const q = query.trim().toLowerCase()
  const hiddenRules = collectHiddenSummaries(files, dirs, hiddenPaths)
  const categories: Record<FileCategory, ProjectFileEntry[]> = {
    tex: [],
    bib: [],
    style: [],
    image: [],
    other: []
  }
  const hiddenMatchFiles: ProjectFileEntry[] = []
  const visibleFiles: ProjectFileEntry[] = []

  for (const f of files) {
    const fName = f.name || baseNameOf(f.rel)
    const matchesQ = !q || f.rel.toLowerCase().includes(q) || fName.toLowerCase().includes(q)
    if (!matchesQ) continue
    if (isPathHidden(f.rel, hiddenPaths)) {
      if (q) hiddenMatchFiles.push(f)
    } else {
      visibleFiles.push(f)
    }
  }

  const claimedByCustom = new Set<string>()
  const resolvedGroups: Array<{ group: CustomFileGroup; files: ProjectFileEntry[] }> = []

  for (const group of customGroups) {
    const matched = visibleFiles.filter(
      (f) => !claimedByCustom.has(f.rel) && group.paths.some((gp) => matchesPathRule(f.rel, gp))
    )
    for (const f of matched) claimedByCustom.add(f.rel)
    if (matched.length > 0 || !q) {
      resolvedGroups.push({ group, files: matched })
    }
  }

  for (const f of visibleFiles) {
    if (claimedByCustom.has(f.rel)) continue
    const bucket = categories[f.category] ?? categories.other
    bucket.push(f)
  }

  return {
    customGroups: resolvedGroups,
    categories,
    hiddenRules,
    hiddenMatchFiles
  }
}
