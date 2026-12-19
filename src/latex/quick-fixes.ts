import type { Issue, IssueQuickFix } from '../protocol'

const SAFE_TLMGR_PKG_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,80}$/

const UNDEFINED_CMD_PACKAGES: Record<string, string> = {
  toprule: 'booktabs',
  midrule: 'booktabs',
  bottomrule: 'booktabs',
  cmidrule: 'booktabs',
  includegraphics: 'graphicx',
  graphicspath: 'graphicx',
  resizebox: 'graphicx',
  scalebox: 'graphicx',
  mathbb: 'amssymb',
  mathfrak: 'amssymb',
  varnothing: 'amssymb',
  square: 'amssymb',
  mathcal: 'amsmath',
  align: 'amsmath',
  eqref: 'amsmath',
  text: 'amsmath',
  operatorname: 'amsmath',
  boldsymbol: 'amsmath',
  substack: 'amsmath',
  cases: 'amsmath',
  href: 'hyperref',
  url: 'hyperref',
  hypersetup: 'hyperref',
  autoref: 'hyperref',
  SI: 'siunitx',
  num: 'siunitx',
  si: 'siunitx',
  qty: 'siunitx',
  unit: 'siunitx',
  captionof: 'capt-of',
  multirow: 'multirow',
  cref: 'cleveref',
  Cref: 'cleveref',
  subfigure: 'subcaption',
  subcaption: 'subcaption'
}

const UNDEFINED_ENV_PACKAGES: Record<string, string> = {
  align: 'amsmath',
  'align*': 'amsmath',
  gather: 'amsmath',
  'gather*': 'amsmath',
  multline: 'amsmath',
  'multline*': 'amsmath',
  cases: 'amsmath',
  tikzpicture: 'tikz',
  minted: 'minted',
  lstlisting: 'listings',
  algorithm: 'algorithm2e',
  algorithmic: 'algorithmicx'
}

function addUniqueFix(fixes: IssueQuickFix[], seen: Set<string>, fix: IssueQuickFix): void {
  const key = `${fix.kind}:${fix.value}`
  if (seen.has(key)) return
  seen.add(key)
  fixes.push(fix)
}

export function inferIssueQuickFixes(issue: Issue): IssueQuickFix[] {
  if (issue.fix) return [issue.fix]

  const fixes: IssueQuickFix[] = []
  const seen = new Set<string>()
  const msg = issue.message ?? ''

  // 1. Missing .sty requirement or File `foo.sty' not found
  if (issue.requirement) {
    const reqMatch = /^package:([A-Za-z0-9][A-Za-z0-9._-]{0,80}?)(?:\.sty)?$/i.exec(issue.requirement.trim())
    if (reqMatch && SAFE_TLMGR_PKG_RE.test(reqMatch[1])) {
      addUniqueFix(fixes, seen, { kind: 'tlmgr', value: reqMatch[1] })
    }
  }
  const missingFileMatch = /File\s+[`'"]([A-Za-z0-9][A-Za-z0-9._-]{0,80})\.sty[`'"]\s+not found/i.exec(msg)
  if (missingFileMatch && SAFE_TLMGR_PKG_RE.test(missingFileMatch[1])) {
    addUniqueFix(fixes, seen, { kind: 'tlmgr', value: missingFileMatch[1] })
  }

  // 2. -shell-escape / minted flag error
  if (/\b(?:shell-escape|write18)\b|minted.*must be invoked with/i.test(msg)) {
    addUniqueFix(fixes, seen, { kind: 'shell-escape', value: 'true' })
  }

  // 3. Undefined citation
  const citeMatch = /Citation\s+[`'"]([^`'"]+)[`'"]\s+.*?undefined/i.exec(msg)
  if (citeMatch && citeMatch[1].trim()) {
    addUniqueFix(fixes, seen, { kind: 'cite-resolve', value: citeMatch[1].trim() })
  }

  // 4. Undefined control sequence or undefined environment
  if (/Undefined control sequence/i.test(msg)) {
    for (const m of msg.matchAll(/\\([A-Za-z@]+)/g)) {
      const pkg = UNDEFINED_CMD_PACKAGES[m[1]]
      if (pkg) addUniqueFix(fixes, seen, { kind: 'usepackage', value: pkg })
    }
  }
  const envMatch = /Environment\s+([^\s]+)\s+undefined/i.exec(msg)
  if (envMatch) {
    const pkg = UNDEFINED_ENV_PACKAGES[envMatch[1]]
    if (pkg) addUniqueFix(fixes, seen, { kind: 'usepackage', value: pkg })
  }

  return fixes
}
