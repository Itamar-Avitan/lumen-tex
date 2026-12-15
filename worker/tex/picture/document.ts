// SPDX-License-Identifier: MIT
// Portions derived from wooseungw/rich-tex-editor (MIT, © 2026 Seungwoo Woo); modified for Lumen TeX.
import { documentClass, loadedPackages, stripComments, type Engine } from './engine'

export type SnippetMode = 'block' | 'inline' | 'display-math' | 'inline-math'
export type Route = 'dvi' | 'xdv' | 'pdf'

export interface PreambleEdits {
  dropLines: number[]
  dropPackages: string[]
  articleClass: boolean
}

export const NO_EDITS: PreambleEdits = { dropLines: [], dropPackages: [], articleClass: false }

export interface Assembly {
  source: string
  preambleFirst: number
  preambleCount: number
  snippetFirst: number
  snippetCount: number
}

const PACKAGE_FOR: Readonly<Record<string, string>> = {
  tikzcd: 'tikz-cd',
  circuitikz: 'circuitikz',
  forest: 'forest',
  pspicture: 'pstricks',
  axis: 'pgfplots',
  semilogxaxis: 'pgfplots',
  semilogyaxis: 'pgfplots',
  loglogaxis: 'pgfplots',
  polaraxis: 'pgfplots',
  ternaryaxis: 'pgfplots',
  smithchart: 'pgfplots',
  groupplot: 'pgfplots'
}

export function packagesFor(snippet: string): string[] {
  const text = stripComments(snippet)
  const needed = new Set<string>()
  if (/\\begin\s*\{(?:tikzpicture|pgfpicture|scope)\}|\\tikz\b|\\begin\s*\{tikzcd\}|\\begin\s*\{circuitikz\}|\\begin\s*\{forest\}/.test(text)) needed.add('tikz')
  for (const m of text.matchAll(/\\begin\s*\{([A-Za-z*]+)\}/g)) {
    const pkg = PACKAGE_FOR[m[1].replace(/\*$/, '')]
    if (pkg) needed.add(pkg)
  }
  if (/\\addplot\b|\\nextgroupplot\b/.test(text)) needed.add('pgfplots')
  if (/\\xymatrix\b|\\begin\s*\{xy\}|\\xygraph\b/.test(text)) needed.add('xy')
  if (/\\pstree\b|\\psline\b|\\rput\b|\\psframe\b/.test(text)) needed.add('pstricks')
  if (/\\(?:chemfig|schemestart)\b/.test(text)) needed.add('chemfig')
  return [...needed]
}

const HANGUL = /[ᄀ-ᇿ㄰-㆏가-힯]/
export const hasHangul = (text: string) => HANGUL.test(text)

export interface Statement {
  first: number
  last: number
  text: string
}

export function statements(preamble: string): Statement[] {
  const lines = preamble.split('\n')
  const out: Statement[] = []
  let depth = 0
  let start = 0
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    for (let j = 0; j < line.length; j++) {
      const c = line[j]
      if (c === '\\') j++
      else if (c === '%') break
      else if (c === '{') depth++
      else if (c === '}') depth = Math.max(0, depth - 1)
    }
    if (depth === 0) {
      out.push({ first: start + 1, last: i + 1, text: lines.slice(start, i + 1).join('\n') })
      start = i + 1
    }
  }
  if (start < lines.length) out.push({ first: start + 1, last: lines.length, text: lines.slice(start).join('\n') })
  return out
}

export function statementAt(preamble: string, line: number): Statement | null {
  return statements(preamble).find((s) => s.first <= line && line <= s.last) ?? null
}

const SIZE_OPTION = /^(?:1[0-2]pt|twocolumn|onecolumn|a4paper|letterpaper|a5paper|b5paper|landscape)$/

function articleLine(line: string): string {
  return line.replace(/\\documentclass\s*(?:\[([^\]]*)\])?\s*\{[^}]*\}/, (_m, options: string | undefined) => {
    const kept = (options ?? '')
      .split(',')
      .map((o) => o.trim())
      .filter((o) => SIZE_OPTION.test(o))
    return `\\documentclass${kept.length ? `[${kept.join(',')}]` : ''}{article}`
  })
}

export function preparePreamble(preamble: string, route: Route, edits: PreambleEdits): string {
  const cls = documentClass(preamble)
  const lines = preamble.split('\n')
  const drop = new Set(edits.dropLines)
  const dropPackages = new Set(edits.dropPackages)
  return lines
    .map((line, i) => {
      if (drop.has(i + 1)) return `%rte: skipped: ${line}`
      let out = line
      out = out.replace(/\\tikzexternalize(?:\s*\[[^\]]*\])?/g, '\\relax')
      out = out.replace(/\\includeonly\s*\{[^}]*\}/g, '')
      if (route !== 'pdf') out = out.replace(/\\pdfoutput\s*=?\s*1\b/g, '')
      if (/\\documentclass\b/.test(out)) {
        if (edits.articleClass || cls === 'standalone' || cls === 'subfiles') out = articleLine(out)
        else if (cls === 'beamer') out = `${articleLine(out)}\\usepackage{beamerarticle}`
        if (route !== 'pdf') {
          out = out.replace(/\\documentclass(\s*\[)?/, (_m, bracket: string | undefined) => (bracket ? `\\documentclass${bracket}dvisvgm,` : '\\documentclass[dvisvgm]'))
        }
      }
      if (dropPackages.size > 0) {
        out = out.replace(/\\(usepackage|RequirePackage)(\s*\[[^\]]*\])?(\s*)\{([^}]*)\}/g, (whole, cmd: string, opts: string | undefined, space: string, list: string) => {
          const kept = list.split(',').filter((name) => !dropPackages.has(name.trim()))
          if (kept.length === list.split(',').length) return whole
          return kept.length === 0 ? '' : `\\${cmd}${opts ?? ''}${space}{${kept.join(',')}}`
        })
      }
      return out
    })
    .join('\n')
}

export const COMMON_TIKZ_LIBRARIES =
  'arrows.meta,arrows,positioning,calc,shapes,shapes.geometric,shapes.misc,decorations.pathreplacing,decorations.pathmorphing,decorations.markings,patterns,fit,backgrounds,matrix,intersections,angles,quotes,3d,shadows,automata,trees,chains'

const LIBRARY_LOADER = /^\s*\\(?:usetikzlibrary|usepgfplotslibrary|SelectTips|xyoption|CompileMatrices)\b/
const ALWAYS_KEEP =
  /^\s*\\(?:pgfplotsset|tikzset|tikzstyle|tikzcdset|forestset|ctikzset|definecolor|colorlet|providecolor|pgfkeys|pgfmathdeclarefunction)\b/

const CS_PREFIX = new Set(['long', 'global', 'outer', 'protected'])
const CS_DEFINERS = new Set([
  'newcommand', 'renewcommand', 'providecommand', 'DeclareRobustCommand', 'DeclareMathOperator',
  'NewDocumentCommand', 'RenewDocumentCommand', 'ProvideDocumentCommand', 'DeclareDocumentCommand',
  'NewExpandableDocumentCommand', 'RenewExpandableDocumentCommand', 'ProvideExpandableDocumentCommand', 'DeclareExpandableDocumentCommand',
  'def', 'gdef', 'edef', 'xdef', 'let',
  'pgfmathsetmacro', 'pgfmathsetlengthmacro', 'pgfmathsettruncatemacro', 'pgfmathsetcount', 'pgfmathsetlength',
  'newlength', 'setlength', 'addtolength',
  'newsavebox', 'newdimen', 'newskip', 'newcount'
])
const ENV_DEFINERS = new Set([
  'newenvironment', 'renewenvironment',
  'NewDocumentEnvironment', 'RenewDocumentEnvironment', 'ProvideDocumentEnvironment', 'DeclareDocumentEnvironment'
])
const COUNTER_DEFINERS = new Set(['newcounter', 'setcounter', 'addtocounter', 'stepcounter', 'refstepcounter'])

const STATEMENT_PACKAGE: ReadonlyArray<[RegExp, string]> = [
  [/^\s*\\(?:usetikzlibrary|tikzset|tikzstyle|pgfmath(?:set(?:length|truncate)?macro|setcount|setlength|declarefunction)|pgfkeys)\b/, 'tikz'],
  [/^\s*\\(?:usepgfplotslibrary|pgfplotsset)\b/, 'pgfplots'],
  [/^\s*\\tikzcdset\b/, 'tikz-cd'],
  [/^\s*\\forestset\b/, 'forest'],
  [/^\s*\\ctikzset\b/, 'circuitikz'],
  [/^\s*\\(?:definecolor|colorlet|providecolor)\b/, 'xcolor'],
  [/^\s*\\(?:SelectTips|xyoption|CompileMatrices)\b/, 'xy']
]

export function impliedPackages(preamble: string): string[] {
  const out = new Set<string>()
  for (const st of statements(stripComments(preamble))) {
    for (const [re, pkg] of STATEMENT_PACKAGE) if (re.test(st.text)) out.add(pkg)
  }
  return [...out]
}

function statementTargets(text: string): { targets: string[]; hasAtTarget: boolean } {
  const targets: string[] = []
  let hasAtTarget = false
  let depth = 0
  let i = 0
  const skipSpace = () => {
    while (i < text.length && /\s/.test(text[i])) i++
  }
  const readCs = (): string | null => {
    if (text[i] !== '\\' || i + 1 >= text.length) return null
    i++
    const start = i
    if (/[A-Za-z@]/.test(text[i])) {
      while (i < text.length && /[A-Za-z@]/.test(text[i])) i++
    } else {
      i++
    }
    return text.slice(start, i)
  }
  const readBracedWord = (): string | null => {
    skipSpace()
    if (text[i] !== '{') return null
    const close = text.indexOf('}', i + 1)
    if (close < 0) return null
    const word = text.slice(i + 1, close).trim()
    i = close + 1
    return word
  }
  const readCsTarget = (): string | null => {
    skipSpace()
    if (text[i] === '{') {
      const saved = i
      i++
      skipSpace()
      const name = readCs()
      skipSpace()
      if (name !== null && text[i] === '}') {
        i++
        return name
      }
      i = saved
      return null
    }
    return readCs()
  }
  while (i < text.length) {
    const c = text[i]
    if (depth > 0) {
      if (c === '\\') i += 2
      else {
        if (c === '{') depth++
        else if (c === '}') depth--
        i++
      }
      continue
    }
    if (c === '{') {
      depth++
      i++
      continue
    }
    if (c !== '\\') {
      i++
      continue
    }
    const cmd = readCs()
    if (!cmd || CS_PREFIX.has(cmd)) continue
    if (cmd === 'newif') {
      const name = readCsTarget()
      if (name) {
        if (name.includes('@')) hasAtTarget = true
        else if (name.startsWith('if') && name.length > 2) {
          const base = name.slice(2)
          targets.push(`cs:${name}`, `cs:${base}true`, `cs:${base}false`)
        }
      }
    } else if (CS_DEFINERS.has(cmd)) {
      skipSpace()
      if (text[i] === '*') i++
      const name = readCsTarget()
      if (name) {
        if (name.includes('@')) hasAtTarget = true
        else if (/^[A-Za-z]+$/.test(name)) targets.push(`cs:${name}`)
      }
      if (cmd === 'let') {
        skipSpace()
        if (text[i] === '=') i++
        skipSpace()
        if (text[i] === '\\') readCs()
        else if (i < text.length) i++
      } else if (cmd === 'def' || cmd === 'gdef' || cmd === 'edef' || cmd === 'xdef') {
        while (i < text.length && text[i] !== '{') {
          if (text[i] === '\\') i += 2
          else i++
        }
      }
    } else if (ENV_DEFINERS.has(cmd)) {
      skipSpace()
      if (text[i] === '*') i++
      const env = readBracedWord()
      if (env) {
        if (env.includes('@')) hasAtTarget = true
        else if (/^[A-Za-z*]+$/.test(env)) targets.push(`env:${env}`)
      }
    } else if (COUNTER_DEFINERS.has(cmd)) {
      const counter = readBracedWord()
      if (counter) {
        if (counter.includes('@')) hasAtTarget = true
        else if (/^[A-Za-z]+$/.test(counter)) {
          targets.push(`counter:${counter}`)
          if (cmd === 'newcounter') targets.push(`counter-def:${counter}`)
        }
      }
    }
  }
  return { targets, hasAtTarget }
}

function collectReferences(text: string, out: Set<string>): void {
  for (const m of text.matchAll(/\\([A-Za-z]+)/g)) {
    const name = m[1]
    out.add(`cs:${name}`)
    if (name.startsWith('the') && name.length > 3) out.add(`counter:${name.slice(3)}`)
  }
  for (const m of text.matchAll(/\\(?:begin|end)\s*\{([A-Za-z*]+)\}/g)) {
    out.add(`env:${m[1]}`)
    out.add(`cs:${m[1]}`)
  }
  for (const m of text.matchAll(/\\(?:value|arabic|roman|Roman|alph|Alph|fnsymbol|stepcounter|refstepcounter|addtocounter|setcounter|usecounter)\s*\{([A-Za-z]+)\}/g)) {
    out.add(`counter:${m[1]}`)
  }
  for (const m of text.matchAll(/\\newcounter\s*\{[A-Za-z]+\}\s*\[([A-Za-z]+)\]/g)) {
    out.add(`counter-def:${m[1]}`)
  }
}

const SAFE_PREAMBLE_BEGIN: readonly string[] = [
  '\\makeatletter',
  '\\let\\rte@orig@newcommand\\newcommand\\let\\rte@orig@renewcommand\\renewcommand',
  '\\def\\rte@define@cmd{\\@ifstar{\\rte@define@cmd@star}{\\rte@define@cmd@nostar}}',
  '\\def\\rte@define@cmd@star#1{\\let#1\\@empty\\rte@orig@renewcommand*{#1}}\\def\\rte@define@cmd@nostar#1{\\let#1\\@empty\\rte@orig@renewcommand{#1}}',
  '\\let\\newcommand\\rte@define@cmd\\let\\renewcommand\\rte@define@cmd',
  '\\let\\rte@orig@newenvironment\\newenvironment\\let\\rte@orig@renewenvironment\\renewenvironment',
  '\\def\\rte@define@env{\\@ifstar{\\rte@define@env@star}{\\rte@define@env@nostar}}',
  '\\def\\rte@define@env@star#1{\\expandafter\\let\\csname #1\\endcsname\\@empty\\rte@orig@renewenvironment*{#1}}\\def\\rte@define@env@nostar#1{\\expandafter\\let\\csname #1\\endcsname\\@empty\\rte@orig@renewenvironment{#1}}',
  '\\let\\newenvironment\\rte@define@env\\let\\renewenvironment\\rte@define@env',
  '\\let\\rte@orig@setcounter\\setcounter\\let\\rte@orig@addtocounter\\addtocounter\\let\\rte@orig@stepcounter\\stepcounter\\let\\rte@orig@refstepcounter\\refstepcounter\\let\\rte@orig@newcounter\\newcounter',
  '\\def\\rte@setcounter#1#2{\\@ifundefined{c@#1}{}{\\rte@orig@setcounter{#1}{#2}}}\\def\\rte@addtocounter#1#2{\\@ifundefined{c@#1}{}{\\rte@orig@addtocounter{#1}{#2}}}',
  '\\def\\rte@stepcounter#1{\\@ifundefined{c@#1}{}{\\rte@orig@stepcounter{#1}}}\\def\\rte@refstepcounter#1{\\@ifundefined{c@#1}{}{\\rte@orig@refstepcounter{#1}}}',
  '\\def\\rte@newcounter#1{\\@ifnextchar[{\\rte@newcounter@opt{#1}}{\\rte@newcounter@noopt{#1}}}',
  '\\def\\rte@newcounter@noopt#1{\\@ifundefined{c@#1}{\\rte@orig@newcounter{#1}}{}}\\def\\rte@newcounter@opt#1[#2]{\\@ifundefined{c@#1}{\\@ifundefined{c@#2}{\\rte@orig@newcounter{#1}}{\\rte@orig@newcounter{#1}[#2]}}{}}',
  '\\let\\setcounter\\rte@setcounter\\let\\addtocounter\\rte@addtocounter\\let\\stepcounter\\rte@stepcounter\\let\\refstepcounter\\rte@refstepcounter\\let\\newcounter\\rte@newcounter',
  '\\let\\rte@orig@setlength\\setlength\\let\\rte@orig@addtolength\\addtolength\\let\\rte@orig@newlength\\newlength',
  '\\def\\rte@setlength#1#2{\\ifdefined#1\\ifx#1\\relax\\else\\rte@orig@setlength{#1}{#2}\\fi\\fi}\\def\\rte@addtolength#1#2{\\ifdefined#1\\ifx#1\\relax\\else\\rte@orig@addtolength{#1}{#2}\\fi\\fi}\\def\\rte@newlength#1{\\ifdefined#1\\else\\rte@orig@newlength{#1}\\fi}',
  '\\let\\setlength\\rte@setlength\\let\\addtolength\\rte@addtolength\\let\\newlength\\rte@newlength',
  '\\ifdefined\\DeclareMathOperator\\let\\rte@orig@DeclareMathOperator\\DeclareMathOperator\\def\\rte@DeclareMathOperator{\\@ifstar{\\rte@DeclareMathOperator@star}{\\rte@DeclareMathOperator@nostar}}\\def\\rte@DeclareMathOperator@star#1{\\let#1\\relax\\rte@orig@DeclareMathOperator*{#1}}\\def\\rte@DeclareMathOperator@nostar#1{\\let#1\\relax\\rte@orig@DeclareMathOperator{#1}}\\let\\DeclareMathOperator\\rte@DeclareMathOperator\\fi',
  '\\ifdefined\\DeclareDocumentCommand\\let\\rte@orig@NewDocumentCommand\\NewDocumentCommand\\let\\rte@orig@RenewDocumentCommand\\RenewDocumentCommand\\let\\rte@orig@NewExpandableDocumentCommand\\NewExpandableDocumentCommand\\let\\rte@orig@RenewExpandableDocumentCommand\\RenewExpandableDocumentCommand\\let\\NewDocumentCommand\\DeclareDocumentCommand\\let\\RenewDocumentCommand\\DeclareDocumentCommand\\let\\NewExpandableDocumentCommand\\DeclareExpandableDocumentCommand\\let\\RenewExpandableDocumentCommand\\DeclareExpandableDocumentCommand\\fi',
  '\\ifdefined\\DeclareDocumentEnvironment\\let\\rte@orig@NewDocumentEnvironment\\NewDocumentEnvironment\\let\\rte@orig@RenewDocumentEnvironment\\RenewDocumentEnvironment\\let\\NewDocumentEnvironment\\DeclareDocumentEnvironment\\let\\RenewDocumentEnvironment\\DeclareDocumentEnvironment\\fi',
  '\\makeatother'
]

const SAFE_PREAMBLE_END: readonly string[] = [
  '\\makeatletter',
  '\\let\\newcommand\\rte@orig@newcommand\\let\\renewcommand\\rte@orig@renewcommand\\let\\newenvironment\\rte@orig@newenvironment\\let\\renewenvironment\\rte@orig@renewenvironment',
  '\\let\\setcounter\\rte@orig@setcounter\\let\\addtocounter\\rte@orig@addtocounter\\let\\stepcounter\\rte@orig@stepcounter\\let\\refstepcounter\\rte@orig@refstepcounter\\let\\newcounter\\rte@orig@newcounter',
  '\\let\\setlength\\rte@orig@setlength\\let\\addtolength\\rte@orig@addtolength\\let\\newlength\\rte@orig@newlength',
  '\\ifdefined\\rte@orig@DeclareMathOperator\\let\\DeclareMathOperator\\rte@orig@DeclareMathOperator\\fi',
  '\\ifdefined\\rte@orig@NewDocumentCommand\\let\\NewDocumentCommand\\rte@orig@NewDocumentCommand\\let\\RenewDocumentCommand\\rte@orig@RenewDocumentCommand\\let\\NewExpandableDocumentCommand\\rte@orig@NewExpandableDocumentCommand\\let\\RenewExpandableDocumentCommand\\rte@orig@RenewExpandableDocumentCommand\\fi',
  '\\ifdefined\\rte@orig@NewDocumentEnvironment\\let\\NewDocumentEnvironment\\rte@orig@NewDocumentEnvironment\\let\\RenewDocumentEnvironment\\rte@orig@RenewDocumentEnvironment\\fi',
  '\\makeatother'
]

const SAFE_PACKAGES = new Set([
  'amsmath', 'amssymb', 'amsfonts', 'amsthm', 'mathtools', 'bm', 'xcolor', 'color', 'siunitx', 'tikz', 'pgf',
  'pgfplots', 'pgfplotstable', 'tikz-cd', 'circuitikz', 'forest', 'xy', 'tikz-3dplot', 'tkz-euclide',
  'tikz-feynman', 'tikzpeople', 'pgfornament', 'chemfig', 'mhchem', 'stmaryrd', 'mathrsfs', 'dsfont',
  'upgreek', 'esint', 'cancel', 'graphicx', 'booktabs', 'array', 'calc', 'etoolbox', 'xparse', 'ifthen',
  'kotex', 'fontspec', 'unicode-math', 'pstricks', 'pst-node', 'pst-plot', 'tikzsymbols', 'smartdiagram',
  'neuralnetwork', 'bayesnet', 'quantikz', 'tikz-network', 'pgf-pie', 'pgf-umlsd', 'pgf-umlcd', 'mathdots'
])

export function reducedPreamble(original: string, snippet: string, engine: Engine, installed: (pkg: string) => boolean, scriptLines: string[] = []): string {
  const lines: string[] = []
  const options = /\\documentclass\s*\[([^\]]*)\]/.exec(stripComments(original))?.[1] ?? ''
  const size = options.split(',').map((o) => o.trim()).filter((o) => /^1[0-2]pt$/.test(o))
  lines.push(`\\documentclass${size.length ? `[${size[0]}]` : ''}{article}`)
  lines.push('\\usepackage{amsmath,amssymb}')
  lines.push(...scriptLines)
  const loaded = new Set<string>(['amsmath', 'amssymb', ...loadedPackages(scriptLines.join('\n'))])
  const pkgLines: string[] = []
  const libraryLines: string[] = []
  const needed = new Set<string>()
  collectReferences(stripComments(snippet), needed)

  interface Candidate {
    index: number
    text: string
    targets: string[]
    kept: boolean
  }
  const userCandidates: Candidate[] = []
  const allStatements = statements(stripComments(original))
  for (let idx = 0; idx < allStatements.length; idx++) {
    const text = allStatements[idx].text
    if (/^\s*\\(?:usepackage|RequirePackage)\b/.test(text)) {
      const names = loadedPackages(text).filter((name) => SAFE_PACKAGES.has(name) && installed(name))
      const usable = names.filter((name) => (name !== 'fontspec' && name !== 'unicode-math') || engine === 'xelatex' || engine === 'lualatex')
      if (usable.length) {
        pkgLines.push(`\\usepackage{${usable.join(',')}}`)
        for (const name of usable) loaded.add(name)
      }
      continue
    }
    if (LIBRARY_LOADER.test(text)) {
      libraryLines.push(text)
      continue
    }
    if (ALWAYS_KEEP.test(text)) {
      userCandidates.push({ index: idx, text, targets: [], kept: true })
      collectReferences(text, needed)
      continue
    }
    const { targets, hasAtTarget } = statementTargets(text)
    if (targets.length > 0 && !hasAtTarget) {
      userCandidates.push({ index: idx, text, targets, kept: false })
    }
  }

  let progress = true
  while (progress) {
    progress = false
    for (const cand of userCandidates) {
      if (cand.kept) continue
      if (cand.targets.some((t) => needed.has(t))) {
        cand.kept = true
        collectReferences(cand.text, needed)
        progress = true
      }
    }
  }

  const keptUserLines = userCandidates.filter((c) => c.kept).map((c) => c.text)
  for (const text of [...libraryLines, ...keptUserLines]) {
    for (const [re, pkg] of STATEMENT_PACKAGE) {
      if (re.test(text) && !loaded.has(pkg) && installed(pkg)) {
        pkgLines.push(pkg === 'xy' ? '\\usepackage[all]{xy}' : `\\usepackage{${pkg}}`)
        loaded.add(pkg)
      }
    }
  }

  lines.push(...pkgLines, ...libraryLines)
  if (keptUserLines.length > 0) {
    lines.push(...SAFE_PREAMBLE_BEGIN, ...keptUserLines, ...SAFE_PREAMBLE_END)
  }
  return lines.join('\n')
}

export function defaultPreamble(snippet: string, scriptLines: string[] = []): string {
  const lines = ['\\documentclass{article}', '\\usepackage{amsmath,amssymb}']
  lines.push(...scriptLines)
  lines.push('\\usepackage{tikz}', `\\usetikzlibrary{${COMMON_TIKZ_LIBRARIES}}`)
  if (packagesFor(snippet).includes('pgfplots')) lines.push('\\usepackage{pgfplots}', '\\pgfplotsset{compat=newest}', '\\usepgfplotslibrary{groupplots,fillbetween}')
  return lines.join('\n')
}

function shipping(route: Route): string[] {
  const lines = ['\\makeatletter', '\\newsavebox\\rte@box', '\\newenvironment{rtesnippet}{\\begin{lrbox}{\\rte@box}}{\\end{lrbox}\\rte@ship}']
  if (route === 'pdf') {
    lines.push(
      '\\def\\rte@ship{\\typeout{RTE-BOX:\\the\\wd\\rte@box:\\the\\ht\\rte@box:\\the\\dp\\rte@box}%',
      '\\hoffset=-1in\\voffset=-1in\\ifdefined\\pagewidth\\pagewidth=\\wd\\rte@box\\pageheight=\\dimexpr\\ht\\rte@box+\\dp\\rte@box\\relax\\else\\pdfpagewidth=\\wd\\rte@box\\pdfpageheight=\\dimexpr\\ht\\rte@box+\\dp\\rte@box\\relax\\fi',
      '\\shipout\\vbox{\\hbox{\\usebox\\rte@box}}}'
    )
  } else {
    lines.push(
      '\\def\\rte@ship{\\typeout{RTE-BOX:\\the\\wd\\rte@box:\\the\\ht\\rte@box:\\the\\dp\\rte@box}%',
      "\\shipout\\hbox{\\special{dvisvgm:bbox rel \\the\\wd\\rte@box\\space\\the\\ht\\rte@box\\space\\the\\dp\\rte@box}\\special{dvisvgm:bbox lock}\\special{dvisvgm:raw <g class='rte-base' data-y='{?y}'/>}\\usebox\\rte@box}}"
    )
  }
  lines.push('\\AtBeginDocument{\\typeout{RTE-FONTSIZE:\\f@size}}', '\\makeatother')
  return lines
}

function ensure(pkg: string): string {
  const load = pkg === 'xy' ? '\\usepackage[all]{xy}' : pkg === 'pgfplots' ? '\\usepackage{pgfplots}\\pgfplotsset{compat=newest}' : `\\usepackage{${pkg}}`
  return `\\makeatletter\\@ifpackageloaded{${pkg}}{\\makeatother}{\\makeatother${load}}`
}

export function assemble(input: { preamble: string; snippet: string; mode: SnippetMode; route: Route }): Assembly {
  const out: string[] = []
  out.push(input.route === 'pdf' ? '%rte' : '\\def\\pgfsysdriver{pgfsys-dvisvgm.def}')
  const preambleFirst = out.length + 1
  const preambleLines = input.preamble.split('\n')
  out.push(...preambleLines)
  for (const pkg of packagesFor(input.snippet)) out.push(ensure(pkg))
  out.push(...shipping(input.route))
  out.push('\\begin{document}')
  const open = input.mode === 'display-math' ? '\\begin{rtesnippet}$\\displaystyle' : input.mode === 'inline-math' ? '\\begin{rtesnippet}$' : '\\begin{rtesnippet}%'
  out.push(open)
  const snippetFirst = out.length + 1
  const math = input.mode === 'display-math' || input.mode === 'inline-math'
  const snippetLines = input.snippet.split('\n').map((line) => (math && line.trim() === '' ? '%' : line))
  out.push(...snippetLines)
  out.push(math ? '$%' : '%')
  out.push('\\end{rtesnippet}', '\\end{document}', '')
  return { source: out.join('\n'), preambleFirst, preambleCount: preambleLines.length, snippetFirst, snippetCount: snippetLines.length }
}
