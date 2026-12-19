// SPDX-License-Identifier: MIT
// Portions derived from wooseungw/rich-tex-editor (MIT, © 2026 Seungwoo Woo); modified for Lumen TeX.

import { de } from './de'
import { en, type Messages, type Plural, type Translation } from './en'
import { es } from './es'
import { fr } from './fr'
import { it } from './it'
import { ja } from './ja'
import { ko } from './ko'
import { pt } from './pt'
import { ru } from './ru'
import { zhHans } from './zh-Hans'
import { zhHant } from './zh-Hant'

interface Language {
  /** BCP-47: `ko`, `zh-Hant`, `pt-BR`. */
  tag: string
  messages: Translation
  /** The babel and polyglossia names that make a document this language. */
  babel: string[]
}

/** Every language: to add one, translate en.ts into a new file and add its line here. */
const LANGUAGES: Language[] = [
  { tag: 'en', messages: en, babel: ['english', 'american', 'USenglish', 'british', 'UKenglish', 'canadian', 'australian', 'newzealand'] },
  { tag: 'ko', messages: ko, babel: ['korean'] },
  { tag: 'ja', messages: ja, babel: ['japanese'] },
  { tag: 'zh-Hans', messages: zhHans, babel: ['chinese', 'schinese', 'chinese-simplified', 'chinese-hans'] },
  { tag: 'zh-Hant', messages: zhHant, babel: ['tchinese', 'chinese-traditional', 'chinese-hant'] },
  { tag: 'es', messages: es, babel: ['spanish', 'spanishmx'] },
  { tag: 'fr', messages: fr, babel: ['french', 'francais', 'frenchb', 'acadian', 'canadien'] },
  { tag: 'de', messages: de, babel: ['ngerman', 'german', 'naustrian', 'austrian', 'nswissgerman', 'swissgerman'] },
  { tag: 'ru', messages: ru, babel: ['russian'] },
  { tag: 'pt', messages: pt, babel: ['portuguese', 'portuges', 'brazil', 'brazilian'] },
  { tag: 'it', messages: it, babel: ['italian'] }
]

const BY_TAG = new Map(LANGUAGES.map((l) => [l.tag.toLowerCase(), l]))
const BY_BABEL = new Map(LANGUAGES.flatMap((l) => l.babel.map((name) => [name.toLowerCase(), l.tag] as const)))

/** The language a babel or polyglossia name stands for, or null when there is none for it. */
export function babelLanguage(name: string): string | null {
  return BY_BABEL.get(name.trim().toLowerCase()) ?? null
}

/**
 * The registered languages to look a BCP-47 tag up in, most specific first and always ending in
 * English: the full tag, then shorter ones (`pt-BR` → `pt`). Chinese without a script picks one
 * by region, as `zh-TW` → `zh-Hant`.
 */
export function localeChain(tag: string | null | undefined): string[] {
  const chain: string[] = []
  const add = (t: string) => {
    const found = BY_TAG.get(t.toLowerCase())
    if (found && !chain.includes(found.tag)) chain.push(found.tag)
  }
  const parts = (tag ?? '').trim().replace(/_/g, '-').split('-').filter(Boolean)
  let expanded = parts
  if (parts[0]?.toLowerCase() === 'zh' && !parts.slice(1).some((p) => /^[a-z]{4}$/i.test(p))) {
    const traditional = parts.slice(1).some((p) => /^(tw|hk|mo)$/i.test(p))
    expanded = ['zh', traditional ? 'Hant' : 'Hans', ...parts.slice(1)]
  }
  add(parts.join('-'))
  for (let n = expanded.length; n > 0; n--) add(expanded.slice(0, n).join('-'))
  for (let n = parts.length; n > 0; n--) add(parts.slice(0, n).join('-'))
  add('en')
  return chain
}

// ---------------------------------------------------------------------------------------------
// The editor's own text

type Ui = Messages['ui']
export type UiKey = { [K in keyof Ui]: Ui[K] extends string ? K : never }[keyof Ui]
export type UiPluralKey = { [K in keyof Ui]: Ui[K] extends Plural ? K : never }[keyof Ui]
type Params = Record<string, string | number>

const messagesOf = (tag: string): Translation | undefined => BY_TAG.get(tag.toLowerCase())?.messages

/** `text` with each `{name}` replaced by `params.name` (and `{{{name}}}` by `{params.name}`). */
export function fill(text: string, params?: Params): string {
  if (!params) return text
  return text.replace(/\{\{\{(\w+)\}\}\}|\{(\w+)\}/g, (whole, braced: string | undefined, plain: string | undefined) => {
    if (braced !== undefined) {
      return braced in params ? `{${String(params[braced])}}` : whole
    }
    if (plain !== undefined) {
      return plain in params ? String(params[plain]) : whole
    }
    return whole
  })
}

let explicitLocale: string | null = null
let lastAutoLocale: string | undefined
let lastNotifiedAutoLocale: string | undefined
let uiChain: string[] | null = null
const localeListeners = new Set<(locale: string) => void>()

function orcaLocale(): string | undefined {
  try {
    return typeof orca !== 'undefined' ? orca.locale : undefined
  } catch {
    return undefined
  }
}

lastAutoLocale = orcaLocale()
lastNotifiedAutoLocale = lastAutoLocale

function activeUiChain(): string[] {
  if (explicitLocale !== null) {
    return (uiChain ??= localeChain(explicitLocale))
  }
  const current = orcaLocale()
  if (uiChain === null || current !== lastAutoLocale) {
    lastAutoLocale = current
    uiChain = localeChain(current)
  }
  return uiChain
}

function uiLanguageFromChain(chain: readonly string[]): string {
  for (const tag of chain) {
    if (messagesOf(tag)?.ui) return tag
  }
  return 'en'
}

/** Subscribes to UI locale changes triggered by `setUiLocale` or `checkAndRefreshLocale`. */
export function onLocaleChange(fn: (locale: string) => void): () => void {
  localeListeners.add(fn)
  return () => {
    localeListeners.delete(fn)
  }
}

/** Checks whether `orca.locale` changed since the last refresh and notifies listeners if so. */
export function checkAndRefreshLocale(): boolean {
  if (explicitLocale !== null) return false
  const current = orcaLocale()
  if (current === lastNotifiedAutoLocale) return false
  lastNotifiedAutoLocale = current
  lastAutoLocale = current
  uiChain = localeChain(current)
  const lang = uiLanguageFromChain(uiChain)
  for (const fn of localeListeners) fn(lang)
  return true
}

/** Sets the editor's language; null goes back to Orca's (`orca.locale`). */
export function setUiLocale(tag: string | null): void {
  const prevLang = uiLanguage()
  if (tag === null) {
    explicitLocale = null
    const current = orcaLocale()
    lastAutoLocale = current
    lastNotifiedAutoLocale = current
    uiChain = localeChain(current)
  } else {
    explicitLocale = tag
    uiChain = localeChain(tag)
  }
  const nextLang = uiLanguage()
  if (nextLang !== prevLang) {
    for (const fn of localeListeners) fn(nextLang)
  }
}

/** The language the editor's UI text is rendered in. */
export function uiLanguage(): string {
  return uiLanguageFromChain(activeUiChain())
}

/** The editor's text for `key` in Orca's language (English where it has none), filled in. */
export function uiText(key: UiKey, params?: Params): string {
  for (const tag of activeUiChain()) {
    const text = messagesOf(tag)?.ui?.[key]
    if (typeof text === 'string') return fill(text, params)
  }
  return fill(en.ui[key], params)
}

const pluralRules = new Map<string, Intl.PluralRules | null>()
function pluralCategory(tag: string, n: number): Intl.LDMLPluralRule {
  if (!pluralRules.has(tag)) {
    try {
      pluralRules.set(tag, new Intl.PluralRules(tag))
    } catch {
      pluralRules.set(tag, null)
    }
  }
  return pluralRules.get(tag)?.select(n) ?? (n === 1 ? 'one' : 'other')
}

/** Like uiText, choosing the form for `count`; `{n}` is the count unless `params` says otherwise. */
export function uiPlural(key: UiPluralKey, count: number, params?: Params): string {
  for (const tag of activeUiChain()) {
    const forms = messagesOf(tag)?.ui?.[key]
    if (forms) return fill(forms[pluralCategory(tag, count)] ?? forms.other, { n: count, ...params })
  }
  const forms = en.ui[key]
  return fill(forms[pluralCategory('en', count)] ?? forms.other, { n: count, ...params })
}

// ---------------------------------------------------------------------------------------------
// Document terms

export type DocTerms = Messages['doc'] & {
  /** The registered language these are in, such as `de`. */
  language: string
}
type CrefKey = keyof Messages['doc']['cref']

const termsCache = new Map<string, DocTerms>()

/** What LaTeX prints for figures, proofs, chapters… in `language` (a BCP-47 tag), English where it has none. */
export function docTerms(language: string): DocTerms {
  const chain = localeChain(language)
  const cached = termsCache.get(chain[0])
  if (cached) return cached
  const own = chain.filter((t) => t !== 'en')
  const terms: DocTerms = { ...en.doc, cref: { ...en.doc.cref }, theorems: { ...en.doc.theorems }, language: chain[0] }
  const flat = terms as unknown as Record<string, unknown>
  for (const tag of [...own].reverse()) {
    const doc = messagesOf(tag)?.doc ?? {}
    for (const [key, value] of Object.entries(doc)) {
      if (key === 'theorems') Object.assign(terms.theorems, value)
      else if (key !== 'cref' && typeof value === 'string') flat[key] = value
    }
  }
  if (own.length > 0) {
    // Lowercase `\cref` names are an English habit: elsewhere they read as the names themselves.
    for (const key of Object.keys(terms.cref) as CrefKey[]) {
      const given = own.map((t) => messagesOf(t)?.doc?.cref?.[key]).find((v) => v !== undefined)
      terms.cref[key] = given ?? terms[key]
    }
  }
  termsCache.set(chain[0], terms)
  return terms
}
