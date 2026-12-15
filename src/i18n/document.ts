// SPDX-License-Identifier: MIT
// Portions derived from wooseungw/rich-tex-editor (MIT, © 2026 Seungwoo Woo); modified for Lumen TeX.

import { babelLanguage, type DocTerms, docTerms } from './index'

/** Each line's text up to an unescaped `%`. */
const stripComments = (text: string) => text.replace(/(^|[^\\])((?:\\\\)*)%.*$/gm, '$1$2')

const options = (list: string | undefined) => (list ?? '').split(',').map((o) => o.trim()).filter(Boolean)

const JAPANESE_CLASSES = /^(?:u?j(?:s)?(?:article|book|report)|ltjs(?:article|book|report)|bxjs(?:article|book|report)|jlreq|tarticle|tbook|treport|ltjarticle|ltjbook|ltjreport)$/
const CHINESE_CLASSES = /^ctex(?:art|rep|book|beamer)$/
const KOREAN_CLASSES = /^(?:oblivoir|kotexarticle|kotexbook|kotexreport)$/

/**
 * The document's language as babel, polyglossia or its class would set it: a tag from ./index,
 * `en` when nothing says otherwise.
 */
export function documentLanguage(source: string): string {
  const begin = /^[^%\n]*?\\begin\s*\{document\}/m.exec(source)
  const preamble = stripComments(begin ? source.slice(0, begin.index + begin[0].length) : source)

  // polyglossia: the last \setdefaultlanguage / \setmainlanguage.
  let main: string | null = null
  for (const m of preamble.matchAll(/\\set(?:default|main)language\s*(?:\[[^\]]*\])?\s*\{([^{}]+)\}/g)) {
    main = babelLanguage(m[1]) ?? 'en'
  }
  if (main) return main

  // babel: `main=`, a \babelprovide[main], else the last language among the class's and babel's options.
  const docclass = /\\documentclass\s*(?:\[([^\]]*)\])?\s*\{([^{}]+)\}/.exec(preamble)
  let babelOptions: string[] | null = null
  for (const m of preamble.matchAll(/\\(?:usepackage|RequirePackage)\s*(?:\[([^\]]*)\])?\s*\{([^{}]+)\}/g)) {
    if (options(m[2]).includes('babel')) babelOptions = [...(babelOptions ?? []), ...options(m[1])]
  }
  if (babelOptions) {
    const all = [...options(docclass?.[1]), ...babelOptions]
    const named = all.map((o) => /^main\s*=\s*(.+)$/.exec(o)?.[1]).find((o) => o !== undefined)
    if (named) return babelLanguage(named) ?? 'en'
    const provided = /\\babelprovide\s*\[[^\]]*\bmain\b[^\]]*\]\s*\{([^{}]+)\}/.exec(preamble)
    if (provided) return babelLanguage(provided[1]) ?? 'en'
    for (let i = all.length - 1; i >= 0; i--) {
      const language = babelLanguage(all[i])
      if (language) return language
    }
  }

  // Classes and packages that typeset in one language.
  const cls = docclass?.[2].trim() ?? ''
  const packages = [...preamble.matchAll(/\\(?:usepackage|RequirePackage)\s*(?:\[([^\]]*)\])?\s*\{([^{}]+)\}/g)].flatMap((m) =>
    options(m[2]).map((name) => ({ name, options: options(m[1]) }))
  )
  const uses = (...names: string[]) => packages.some((p) => names.includes(p.name))
  if (KOREAN_CLASSES.test(cls) || uses('kotex', 'xetexko', 'luatexko')) return 'ko'
  const ctex = CHINESE_CLASSES.test(cls) ? options(docclass?.[1]) : packages.find((p) => p.name === 'ctex')?.options
  if (ctex && !ctex.includes('scheme=plain')) return 'zh-Hans'
  if (JAPANESE_CLASSES.test(cls) || uses('luatexja', 'luatexja-preset')) return 'ja'
  return 'en'
}

/** The `\…name` commands a document may redefine, and the term each one names. */
type NameTerm = 'figure' | 'table' | 'proof' | 'abstract' | 'references' | 'bibliography' | 'contents' | 'appendix' | 'chapter' | 'part'
const NAME_MACROS: Record<string, NameTerm> = {
  figurename: 'figure',
  tablename: 'table',
  proofname: 'proof',
  abstractname: 'abstract',
  refname: 'references',
  bibname: 'bibliography',
  contentsname: 'contents',
  appendixname: 'appendix',
  chaptername: 'chapter',
  partname: 'part'
}
const REDEFINITION =
  /\\(?:(?:renew|new|provide)command\s*\*?\s*\{?\s*\\([a-z]+name)\s*\}?|def\s*\\([a-z]+name))\s*\{((?:[^{}]|\{[^{}]*\})*)\}/g

let last: { source: string; terms: DocTerms } | null = null

/**
 * What the document prints for figures, proofs, chapters…: its language's terms, with the ones it
 * redefines (`\renewcommand{\figurename}{Fig.}`) as it writes them.
 */
export function documentTerms(source: string): DocTerms {
  if (last?.source === source) return last.terms
  let terms = docTerms(documentLanguage(source))
  if (/\\[a-z]+name\b/.test(source)) {
    const own: Partial<Record<NameTerm, string>> = {}
    for (const m of stripComments(source).matchAll(REDEFINITION)) {
      const key = Object.hasOwn(NAME_MACROS, m[1] ?? m[2]) ? NAME_MACROS[m[1] ?? m[2]] : undefined
      const text = m[3].replace(/\\[a-zA-Z]+\*?/g, '').replace(/[{}]/g, '').replace(/~|\\ /g, ' ').trim()
      if (key && text) own[key] = text
    }
    if (Object.keys(own).length > 0) terms = { ...terms, ...own }
  }
  last = { source, terms }
  return terms
}
