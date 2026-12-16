// Pure ignore-rule presets, parser, serializer, and gitignore-style matcher shared by worker & UI.

export type IgnoreScope = 'gitignore' | 'local' | 'overleaf'

export interface IgnorePreset {
  id: string
  label: string
  description: string
  patterns: string[]
  recommendedFor: IgnoreScope[]
}

export const IGNORE_PRESETS: readonly IgnorePreset[] = [
  {
    id: 'latex-build',
    label: 'LaTeX build artifacts',
    description: 'Auxiliary compiler files (.aux, .log, .synctex.gz, .fdb_latexmk, .fls, .bbl, .out, .toc, minted)',
    patterns: [
      '*.aux',
      '*.log',
      '*.synctex.gz',
      '*.synctex(busy)',
      '*.fdb_latexmk',
      '*.fls',
      '*.out',
      '*.toc',
      '*.lof',
      '*.lot',
      '*.bbl',
      '*.blg',
      '*.bcf',
      '*.run.xml',
      '*.nav',
      '*.snm',
      '*.vrb',
      '*.xdv',
      '*.dvi',
      '*.idx',
      '*.ilg',
      '*.ind',
      '*.lol',
      '*.thm',
      '_minted-*/',
      '*.pyg'
    ],
    recommendedFor: ['gitignore', 'local', 'overleaf']
  },
  {
    id: 'compiled-pdf',
    label: 'Compiled PDFs',
    description: 'Ignore generated .pdf files (uncheck if your repo tracks figure PDFs)',
    patterns: ['*.pdf'],
    recommendedFor: []
  },
  {
    id: 'lumen-review',
    label: 'Lumen review comments & threads',
    description: 'Keep .lumen-review/ out of this scope (recommended for Overleaf-only or private local clones)',
    patterns: ['.lumen-review/', '.lumen-review.json'],
    recommendedFor: ['overleaf', 'local']
  },
  {
    id: 'os-editor',
    label: 'OS & editor files',
    description: '.DS_Store, Thumbs.db, swap/backup files, .vscode/, .idea/',
    patterns: ['.DS_Store', 'Thumbs.db', 'Desktop.ini', '*.swp', '*.swo', '*~', '.vscode/', '.idea/'],
    recommendedFor: ['gitignore', 'local', 'overleaf']
  },
  {
    id: 'github-ci',
    label: 'GitHub & repo metadata',
    description: '.github/, README.md, LICENSE, .gitignore, .gitattributes (keeps Overleaf paper tree clean)',
    patterns: ['.github/', 'README.md', 'LICENSE', '.gitignore', '.gitattributes'],
    recommendedFor: ['overleaf']
  },
  {
    id: 'scripts-data',
    label: 'Scripts, notebooks & Python cache',
    description: '__pycache__/, *.pyc, .venv/, .ipynb_checkpoints/, *.ipynb, scripts/',
    patterns: ['__pycache__/', '*.pyc', '.venv/', '.ipynb_checkpoints/', '*.ipynb', 'scripts/'],
    recommendedFor: ['overleaf']
  }
]

const MANAGED_BEGIN = '# lumen-tex:begin'
const MANAGED_END = '# lumen-tex:end'

function normalizeRule(line: string): string {
  return line.trim()
}

function stripLeadingSlash(rule: string): string {
  return rule.startsWith('/') ? rule.slice(1) : rule
}

/**
 * Extract active ignore patterns (ignoring blank lines and comments) from file text.
 */
export function extractActivePatterns(text: string): string[] {
  const out: string[] = []
  for (const raw of text.split(/\r?\n/)) {
    const trimmed = raw.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    out.push(trimmed)
  }
  return out
}

/**
 * Parse an ignore file (.gitignore, .git/info/exclude, or .overleafignore) into enabled preset IDs
 * and remaining custom patterns, so users can toggle presets and edit individual files/patterns cleanly.
 */
export function parseIgnoreFile(text: string): {
  enabledPresetIds: string[]
  customPatterns: string[]
} {
  const active = extractActivePatterns(text)
  const normalizedSet = new Set(active.map((p) => stripLeadingSlash(p)))
  const enabledPresetIds: string[] = []
  const consumed = new Set<string>()

  for (const preset of IGNORE_PRESETS) {
    // Consider a preset enabled if all of its patterns are present (either with or without leading `/`)
    const allPresent = preset.patterns.every((p) => normalizedSet.has(stripLeadingSlash(p)))
    if (allPresent) {
      enabledPresetIds.push(preset.id)
      for (const p of preset.patterns) consumed.add(stripLeadingSlash(p))
    }
  }

  const customPatterns: string[] = []
  const seenCustom = new Set<string>()
  for (const rule of active) {
    const norm = stripLeadingSlash(rule)
    if (consumed.has(norm)) continue
    if (!seenCustom.has(rule)) {
      seenCustom.add(rule)
      customPatterns.push(rule)
    }
  }

  return { enabledPresetIds, customPatterns }
}

/**
 * Serialize enabled presets + custom patterns into a clean ignore file while preserving any
 * user-authored comment headers outside the managed block.
 */
export function serializeIgnoreFile(
  existingText: string,
  enabledPresetIds: string[],
  customPatterns: string[]
): string {
  const presetSet = new Set(enabledPresetIds)
  const presetPatternOrder: Array<{ preset: IgnorePreset; patterns: string[] }> = []
  const allManaged = new Set<string>()

  for (const preset of IGNORE_PRESETS) {
    if (!presetSet.has(preset.id)) continue
    presetPatternOrder.push({ preset, patterns: preset.patterns })
    for (const p of preset.patterns) allManaged.add(stripLeadingSlash(p))
  }

  const cleanCustom: string[] = []
  const seenCustom = new Set<string>()
  for (const raw of customPatterns) {
    const rule = normalizeRule(raw)
    if (!rule || rule.startsWith('#')) continue
    const norm = stripLeadingSlash(rule)
    if (allManaged.has(norm) || seenCustom.has(rule)) continue
    seenCustom.add(rule)
    cleanCustom.push(rule)
  }

  // Keep any non-managed comment header lines that were outside lumen-tex block
  const preservedComments: string[] = []
  let inManaged = false
  for (const raw of existingText.split(/\r?\n/)) {
    const t = raw.trim()
    if (t === MANAGED_BEGIN) {
      inManaged = true
      continue
    }
    if (t === MANAGED_END) {
      inManaged = false
      continue
    }
    if (inManaged) continue
    if (t.startsWith('#') && !t.startsWith('# --- ')) {
      preservedComments.push(raw)
    }
  }

  const sections: string[] = []
  if (preservedComments.length > 0) {
    sections.push(preservedComments.join('\n'))
  }

  const managedLines: string[] = []
  if (presetPatternOrder.length > 0 || cleanCustom.length > 0) {
    managedLines.push(MANAGED_BEGIN)
    for (const { preset, patterns } of presetPatternOrder) {
      managedLines.push(`# --- ${preset.label} ---`)
      for (const p of patterns) managedLines.push(p)
    }
    if (cleanCustom.length > 0) {
      if (presetPatternOrder.length > 0) managedLines.push('# --- Custom files & patterns ---')
      for (const p of cleanCustom) managedLines.push(p)
    }
    managedLines.push(MANAGED_END)
  }

  if (managedLines.length > 0) {
    sections.push(managedLines.join('\n'))
  }

  if (sections.length === 0) return ''
  return sections.join('\n\n') + '\n'
}

function globToRegExp(pattern: string): RegExp {
  let out = '^'
  let i = 0
  while (i < pattern.length) {
    const ch = pattern[i]
    if (ch === '*') {
      if (pattern[i + 1] === '*') {
        if (pattern[i + 2] === '/') {
          out += '(?:.*/)?'
          i += 3
        } else {
          out += '.*'
          i += 2
        }
      } else {
        out += '[^/]*'
        i += 1
      }
    } else if (ch === '?') {
      out += '[^/]'
      i += 1
    } else if ('\\^$.|+()[]{}'.includes(ch)) {
      out += '\\' + ch
      i += 1
    } else {
      out += ch
      i += 1
    }
  }
  out += '$'
  return new RegExp(out)
}

function matchSinglePattern(relPath: string, rawPattern: string): boolean {
  let pat = rawPattern.trim()
  if (!pat || pat.startsWith('#')) return false

  const dirOnly = pat.endsWith('/')
  if (dirOnly) pat = pat.slice(0, -1)
  if (!pat) return false

  const anchored = pat.startsWith('/') || pat.includes('/')
  if (pat.startsWith('/')) pat = pat.slice(1)
  if (!pat) return false

  const re = globToRegExp(pat)
  const segments = relPath.split('/')

  if (dirOnly) {
    // Matches any file inside a matching directory at any depth (unless anchored)
    if (anchored) {
      // Check every directory prefix of relPath (excluding leaf if file, plus full path if dir path passed)
      for (let k = 1; k <= segments.length; k += 1) {
        const prefix = segments.slice(0, k).join('/')
        if (re.test(prefix)) return true
      }
      return false
    }
    // Unanchored dir name (e.g. `_minted-*/` or `.lumen-review/`): matches any segment
    for (let k = 0; k < segments.length; k += 1) {
      if (re.test(segments[k])) return true
    }
    return false
  }

  if (anchored) {
    if (re.test(relPath)) return true
    // Also match descendants if pattern points to a directory path without trailing slash (e.g. `.lumen-review`)
    for (let k = 1; k < segments.length; k += 1) {
      if (re.test(segments.slice(0, k).join('/'))) return true
    }
    return false
  }

  // Unanchored pattern without slash (e.g. `*.aux`, `.DS_Store`, `README.md`): matches basename or any parent segment
  for (let k = 0; k < segments.length; k += 1) {
    if (re.test(segments[k])) return true
  }
  return false
}

/**
 * Evaluate gitignore-style patterns (last matching rule wins, `!pattern` negates) against a
 * repo-relative forward-slash path (e.g. `.lumen-review/manifest.json` or `sections/intro.tex`).
 */
export function matchIgnorePatterns(relPath: string, patterns: readonly string[]): boolean {
  const clean = relPath.replace(/\\/g, '/').replace(/^\/+/, '').replace(/\/+$/, '')
  if (!clean) return false
  let ignored = false
  for (const raw of patterns) {
    const trimmed = raw.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    if (trimmed.startsWith('!')) {
      const inner = trimmed.slice(1)
      if (matchSinglePattern(clean, inner)) ignored = false
    } else {
      if (matchSinglePattern(clean, trimmed)) ignored = true
    }
  }
  return ignored
}

export function buildDefaultCommitMessage(paths: readonly string[]): string {
  if (paths.length === 0) return 'Update project files'
  if (paths.length === 1) return `Update ${paths[0]}`
  if (paths.length === 2) return `Update ${paths[0]} and ${paths[1]}`
  return `Update ${paths[0]} and ${paths.length - 1} other files`
}
