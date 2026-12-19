import type { VenueBudgetConfig } from '../protocol'

export interface VenueSeed {
  id: string
  venue: string
  unit: 'pages' | 'words'
  limit: number
  abstractLimit?: number
  cameraReadyBonus?: number
  matches: string[]
}

export const VENUE_LIMITS: readonly VenueSeed[] = [
  {
    id: 'icml2026',
    venue: 'ICML 2026',
    unit: 'pages',
    limit: 8,
    cameraReadyBonus: 1,
    matches: ['icml2027', 'icml2026', 'icml2025', 'icml2024', 'icml']
  },
  {
    id: 'neurips_2025',
    venue: 'NeurIPS 2025',
    unit: 'pages',
    limit: 9,
    cameraReadyBonus: 1,
    matches: ['neurips_2026', 'neurips_2025', 'neurips_2024', 'neurips_2023', 'neurips']
  },
  {
    id: 'iclr2026_conference',
    venue: 'ICLR 2026',
    unit: 'pages',
    limit: 9,
    cameraReadyBonus: 1,
    matches: ['iclr2026_conference', 'iclr2025_conference', 'iclr2024_conference', 'iclr']
  },
  {
    id: 'cvpr',
    venue: 'CVPR',
    unit: 'pages',
    limit: 8,
    matches: ['cvpr', 'iccv']
  },
  {
    id: 'eccv',
    venue: 'ECCV',
    unit: 'pages',
    limit: 14,
    matches: ['eccv']
  },
  {
    id: 'acl',
    venue: 'ACL',
    unit: 'pages',
    limit: 8,
    cameraReadyBonus: 1,
    matches: ['acl', 'acl_latex', 'emnlp', 'naacl', 'eacl', 'coling']
  },
  {
    id: 'aaai',
    venue: 'AAAI',
    unit: 'pages',
    limit: 7,
    cameraReadyBonus: 1,
    matches: ['aaai2026', 'aaai2025', 'aaai25', 'aaai24', 'aaai']
  },
  {
    id: 'ieee',
    venue: 'IEEEtran',
    unit: 'pages',
    limit: 8,
    matches: ['ieeetran', 'ieeeconf']
  },
  {
    id: 'acm',
    venue: 'acmart',
    unit: 'pages',
    limit: 10,
    matches: ['acmart']
  },
  {
    id: 'llncs',
    venue: 'LNCS',
    unit: 'pages',
    limit: 12,
    matches: ['llncs']
  },
  {
    id: 'jmlr',
    venue: 'JMLR',
    unit: 'pages',
    limit: 30,
    matches: ['jmlr', 'jmlr2e']
  },
  {
    id: 'nature',
    venue: 'Nature',
    unit: 'words',
    limit: 3000,
    abstractLimit: 150,
    matches: ['nature', 'naturemag', 'sn-jnl']
  },
  {
    id: 'science',
    venue: 'Science',
    unit: 'words',
    limit: 2500,
    abstractLimit: 125,
    matches: ['science', 'scicite']
  },
  {
    id: 'revtex',
    venue: 'RevTeX (PRL)',
    unit: 'words',
    limit: 3750,
    abstractLimit: 150,
    matches: ['revtex4-2', 'revtex4-1', 'revtex']
  },
  {
    id: 'pnas',
    venue: 'PNAS',
    unit: 'pages',
    limit: 6,
    matches: ['pnas-new', 'pnas']
  }
]

const MAGIC_BUDGET_RE = /^\s*%\s*!\s*LUMEN\s+budget\s*=\s*(.+?)\s*$/im

/**
 * Parses `% !LUMEN budget = 9pages` or `% !LUMEN budget = 4500words` or `% !LUMEN budget = 9pages | 4500words`.
 */
export function parseMagicBudget(text: string): VenueBudgetConfig | null {
  const match = MAGIC_BUDGET_RE.exec(text)
  if (!match) return null

  const parts = match[1].split('|').map((p) => p.trim()).filter(Boolean)
  let pages: number | null = null
  let words: number | null = null

  for (const part of parts) {
    const m = /^(\d[\d,]*(?:\.\d+)?)\s*(pages?|pp|words?|w)\b/i.exec(part)
    if (!m) continue
    const num = Number(m[1].replace(/,/g, ''))
    if (!Number.isFinite(num) || num <= 0) continue
    const unitToken = m[2].toLowerCase()
    if (unitToken.startsWith('p')) {
      if (pages === null) pages = num
    } else if (words === null) {
      words = num
    }
  }

  if (pages !== null) {
    return { venue: 'Custom', unit: 'pages', limit: pages, source: 'magic' }
  }
  if (words !== null) {
    return { venue: 'Custom', unit: 'words', limit: words, source: 'magic' }
  }
  return null
}

function matchVenueSeed(name: string): VenueSeed | null {
  const norm = name.trim().toLowerCase().replace(/\.(sty|cls)$/, '')
  if (!norm) return null
  for (const seed of VENUE_LIMITS) {
    for (const pattern of seed.matches) {
      if (norm === pattern || norm.startsWith(pattern)) {
        return seed
      }
    }
  }
  return null
}

const CAMERA_READY_OPTIONS = new Set([
  'final',
  'accepted',
  'preprint',
  'camera-ready',
  'nonanonymous',
  'anonymous=false'
])

export function isCameraReadyDocument(opts: {
  documentClassOptions?: readonly string[]
  preambleText?: string
}): boolean {
  const options = (opts.documentClassOptions ?? []).map((o) => o.trim().toLowerCase())
  if (options.some((o) => CAMERA_READY_OPTIONS.has(o))) return true
  if (opts.preambleText) {
    const stripped = opts.preambleText.replace(/(^|[^\\])%.*$/gm, '$1')
    // Respect template mode macros like `\newcommand{\papermode}{review}` where `\usepackage[accepted]`
    // appears inside a conditional `\ifdefstring{\papermode}{camera_ready}` branch.
    const modeMacro = /\\(?:new|renew)command\s*\{\s*\\papermode\s*\}\s*\{\s*([^}\s]+)\s*\}/i.exec(stripped)
    if (modeMacro) {
      const modeVal = modeMacro[1].toLowerCase()
      return modeVal === 'camera_ready' || modeVal === 'camera-ready' || modeVal === 'accepted' || modeVal === 'final'
    }
    for (const m of stripped.matchAll(/\\usepackage\s*\[([^\]]+)\]\s*\{[^}]+\}/gi)) {
      const pkgOpts = m[1]
        .split(',')
        .map((o) => o.trim().toLowerCase())
        .filter(Boolean)
      if (pkgOpts.some((o) => CAMERA_READY_OPTIONS.has(o))) {
        return true
      }
    }
    if (/\\(?:iclrfinalcopy|neuripsfinalcopy|cvprfinalcopy|aclfinalcopy|preprintcopy)\b/i.test(stripped)) {
      return true
    }
  }
  return false
}

export function detectVenueBudget(opts: {
  documentClass?: string | null
  documentClassOptions?: readonly string[]
  packages?: readonly string[]
  preambleText?: string
}): VenueBudgetConfig | null {
  if (opts.preambleText) {
    const magic = parseMagicBudget(opts.preambleText)
    if (magic) return magic
  }

  const cameraReady = isCameraReadyDocument(opts)

  for (const pkg of opts.packages ?? []) {
    const seed = matchVenueSeed(pkg)
    if (seed) {
      const bonus = cameraReady && seed.cameraReadyBonus ? seed.cameraReadyBonus : 0
      return {
        venue: seed.venue,
        unit: seed.unit,
        limit: seed.limit + bonus,
        ...(seed.abstractLimit !== undefined ? { abstractLimit: seed.abstractLimit } : {}),
        ...(seed.cameraReadyBonus !== undefined ? { cameraReadyBonus: seed.cameraReadyBonus } : {}),
        source: 'package'
      }
    }
  }

  if (opts.documentClass) {
    const seed = matchVenueSeed(opts.documentClass)
    if (seed) {
      const bonus = cameraReady && seed.cameraReadyBonus ? seed.cameraReadyBonus : 0
      return {
        venue: seed.venue,
        unit: seed.unit,
        limit: seed.limit + bonus,
        ...(seed.abstractLimit !== undefined ? { abstractLimit: seed.abstractLimit } : {}),
        ...(seed.cameraReadyBonus !== undefined ? { cameraReadyBonus: seed.cameraReadyBonus } : {}),
        source: 'class'
      }
    }
  }

  return null
}

export interface VenueBudgetMetrics {
  bodyEndHit?: { page: number; y: number } | null
  pageHeightPt?: number | null
  totalPages?: number | null
  bodyWordCount?: number | null
  abstractWordCount?: number | null
}

export interface VenueBudgetStatus {
  config: VenueBudgetConfig
  used: number
  limit: number
  ratio: number
  tone: 'ok' | 'warning' | 'danger'
  label: string
  tooltip: string
  abstractUsed?: number
  abstractLimit?: number
  abstractOver?: boolean
}

/** Computes main-body page/word budget usage, tone (<85% ok, 85–100% warning, >100% danger), and formatted labels. */
export function computeVenueBudgetStatus(
  config: VenueBudgetConfig,
  metrics: VenueBudgetMetrics
): VenueBudgetStatus | null {
  let used: number | null = null

  if (config.unit === 'pages') {
    if (metrics.bodyEndHit && metrics.pageHeightPt && metrics.pageHeightPt > 0) {
      const frac = Math.max(0, Math.min(1, metrics.bodyEndHit.y / metrics.pageHeightPt))
      used = Math.max(0, metrics.bodyEndHit.page - 1 + frac)
    } else if (typeof metrics.totalPages === 'number' && metrics.totalPages > 0) {
      used = metrics.totalPages
    }
    if (used === null) return null
    used = Math.round(used * 10) / 10
  } else {
    if (typeof metrics.bodyWordCount !== 'number') return null
    used = Math.max(0, Math.round(metrics.bodyWordCount))
  }

  const ratio = config.limit > 0 ? used / config.limit : 0
  const tone: VenueBudgetStatus['tone'] = ratio > 1 ? 'danger' : ratio >= 0.85 ? 'warning' : 'ok'

  const label =
    config.unit === 'pages'
      ? `${Number.isInteger(used) ? used : used.toFixed(1)} / ${config.limit} pp`
      : `${used.toLocaleString('en-US')} / ${config.limit.toLocaleString('en-US')} w`

  const unitWord = config.unit === 'pages' ? 'pages' : 'words'
  const tooltip = `${config.venue}: ${used} of ${config.limit} (${unitWord}) in main body`

  const abstractUsed =
    typeof metrics.abstractWordCount === 'number' ? metrics.abstractWordCount : undefined
  const abstractLimit = config.abstractLimit
  const abstractOver =
    abstractUsed !== undefined && abstractLimit !== undefined ? abstractUsed > abstractLimit : undefined

  return {
    config,
    used,
    limit: config.limit,
    ratio,
    tone,
    label,
    tooltip,
    ...(abstractUsed !== undefined ? { abstractUsed } : {}),
    ...(abstractLimit !== undefined ? { abstractLimit } : {}),
    ...(abstractOver !== undefined ? { abstractOver } : {})
  }
}
