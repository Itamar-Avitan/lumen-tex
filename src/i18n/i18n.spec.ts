import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { afterEach, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { de } from './de'
import { en, type Plural, type Translation } from './en'
import { es } from './es'
import { fr } from './fr'
import {
  checkAndRefreshLocale,
  docTerms,
  fill,
  onLocaleChange,
  setUiLocale,
  uiLanguage,
  uiPlural,
  uiText
} from './index'
import { it } from './it'
import { ja } from './ja'
import { ko } from './ko'
import { pt } from './pt'
import { ru } from './ru'
import { zhHans } from './zh-Hans'
import { zhHant } from './zh-Hant'

const LOCALES: ReadonlyArray<[string, Translation]> = [
  ['en', en],
  ['de', de],
  ['es', es],
  ['fr', fr],
  ['it', it],
  ['ja', ja],
  ['ko', ko],
  ['pt', pt],
  ['ru', ru],
  ['zh-Hans', zhHans],
  ['zh-Hant', zhHant]
]

function extractPlaceholders(text: string): string[] {
  const names = new Set<string>()
  for (const m of text.matchAll(/\{(\w+)\}/g)) {
    names.add(m[1])
  }
  return [...names].sort()
}

function isPluralObj(val: unknown): val is Plural {
  return typeof val === 'object' && val !== null && 'other' in val
}

afterEach(() => {
  setUiLocale(null)
})

test('all 11 locales have 100% ui key, Plural .other, and {placeholder} parity with en.ts', () => {
  const enUi = en.ui
  const enKeys = Object.keys(enUi) as Array<keyof typeof enUi>

  for (const [tag, tr] of LOCALES) {
    assert.ok(tr.ui, `${tag} must define ui`)
    const trUi = tr.ui as Record<string, unknown>

    // No missing keys
    for (const key of enKeys) {
      const enVal = enUi[key]
      const trVal = trUi[key]
      assert.notEqual(trVal, undefined, `${tag}.ui is missing key "${key}"`)

      if (isPluralObj(enVal)) {
        assert.ok(isPluralObj(trVal), `${tag}.ui.${key} must be a Plural object`)
        assert.equal(typeof trVal.other, 'string', `${tag}.ui.${key}.other must be a string`)
        assert.ok(trVal.other.trim().length > 0, `${tag}.ui.${key}.other must be non-empty`)

        const expectedVars = extractPlaceholders(enVal.other)
        for (const [form, text] of Object.entries(trVal)) {
          if (typeof text !== 'string') continue
          assert.ok(text.trim().length > 0, `${tag}.ui.${key}.${form} must be non-empty`)
          assert.deepEqual(
            extractPlaceholders(text),
            expectedVars,
            `${tag}.ui.${key}.${form} placeholders mismatch`
          )
        }
      } else {
        assert.equal(typeof trVal, 'string', `${tag}.ui.${key} must be a string`)
        assert.ok((trVal as string).trim().length > 0, `${tag}.ui.${key} must be non-empty`)
        assert.deepEqual(
          extractPlaceholders(trVal as string),
          extractPlaceholders(enVal),
          `${tag}.ui.${key} placeholders mismatch`
        )
      }
    }

    // No stray extra keys
    for (const key of Object.keys(trUi)) {
      assert.ok(key in enUi, `${tag}.ui has unexpected key "${key}" not present in en.ui`)
    }
  }
})

test('all 11 locales have 100% doc.cref key parity and doc terms', () => {
  const enCref = en.doc.cref
  const crefKeys = Object.keys(enCref) as Array<keyof typeof enCref>

  for (const [tag, tr] of LOCALES) {
    assert.ok(tr.doc, `${tag} must define doc`)
    assert.ok(tr.doc.cref, `${tag}.doc must define cref`)
    const trCref = tr.doc.cref as Record<string, unknown>
    for (const key of crefKeys) {
      assert.equal(typeof trCref[key], 'string', `${tag}.doc.cref.${key} must be a string`)
      assert.ok((trCref[key] as string).trim().length > 0, `${tag}.doc.cref.${key} must be non-empty`)
    }
    for (const key of Object.keys(trCref)) {
      assert.ok(key in enCref, `${tag}.doc.cref has unexpected key "${key}"`)
    }
    const terms = docTerms(tag)
    assert.equal(terms.language, tag)
    assert.equal(terms.cref.figure, trCref.figure)
  }
})

test('askAgentFixPrompt placeholders are {severity}, {location}, {message} across all locales', () => {
  for (const [tag] of LOCALES) {
    setUiLocale(tag)
    const rendered = uiText('askAgentFixPrompt', {
      severity: 'error',
      location: 'main.tex:12',
      message: 'Undefined control sequence'
    })
    assert.equal(/\{(severity|location|message|file|line)\}/.test(rendered), false, `${tag} left unreplaced placeholder: ${rendered}`)
    assert.ok(rendered.includes('error'))
    assert.ok(rendered.includes('main.tex:12'))
    assert.ok(rendered.includes('Undefined control sequence'))
  }
  assert.deepEqual(extractPlaceholders(en.ui.askAgentFixPrompt), ['location', 'message', 'severity'])
})

test('dynamic orca.locale refresh updates uiChain and notifies onLocaleChange without calling orca.on', () => {
  const prevOrca = (globalThis as { orca?: unknown }).orca
  let onCalled = false
  const mockOrca = {
    locale: 'en',
    on() {
      onCalled = true
    }
  }
  ;(globalThis as { orca?: unknown }).orca = mockOrca

  const events: string[] = []
  const off = onLocaleChange((loc) => events.push(loc))

  try {
    setUiLocale(null)
    checkAndRefreshLocale()
    events.length = 0

    assert.equal(uiLanguage(), 'en')
    assert.equal(uiText('compile'), 'Compile')

    // Mutate orca.locale dynamically
    mockOrca.locale = 'de-AT'
    // Direct lookup immediately reflects dynamic orca.locale without manual refresh
    assert.equal(uiLanguage(), 'de')
    assert.equal(uiText('compile'), 'Kompilieren')
    assert.equal(uiPlural('words', 1), '1 Wort')
    assert.equal(uiPlural('words', 3), '3 Wörter')

    // checkAndRefreshLocale notifies listeners once per change
    assert.equal(checkAndRefreshLocale(), true)
    assert.deepEqual(events, ['de'])
    assert.equal(checkAndRefreshLocale(), false)
    assert.deepEqual(events, ['de'])

    mockOrca.locale = 'zh-TW'
    assert.equal(checkAndRefreshLocale(), true)
    assert.deepEqual(events, ['de', 'zh-Hant'])
    assert.equal(uiText('compile'), '編譯')

    assert.equal(onCalled, false)
    assert.equal(fill('Hello {name}', { name: 'TeX' }), 'Hello TeX')
    assert.equal(fill('Add \\usepackage{{{pkg}}}', { pkg: 'booktabs' }), 'Add \\usepackage{booktabs}')
    assert.equal(fill('Insert: \\citep{{{key}}}', { key: 'knuth84' }), 'Insert: \\citep{knuth84}')
  } finally {
    off()
    ;(globalThis as { orca?: unknown }).orca = prevOrca
    setUiLocale(null)
  }
})

function collectTsFiles(dir: string, out: string[]): void {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry)
    const st = statSync(full)
    if (st.isDirectory()) {
      collectTsFiles(full, out)
    } else if (entry.endsWith('.ts') && !entry.endsWith('.spec.ts') && !entry.endsWith('.d.ts')) {
      out.push(full)
    }
  }
}

function skipString(src: string, idx: number): number {
  const quote = src[idx]
  let i = idx + 1
  while (i < src.length) {
    const ch = src[i]
    if (ch === '\\') {
      i += 2
      continue
    }
    if (quote === '`' && ch === '$' && src[i + 1] === '{') {
      i += 2
      let depth = 1
      while (i < src.length && depth > 0) {
        if (src[i] === "'" || src[i] === '"' || src[i] === '`') {
          i = skipString(src, i)
          continue
        }
        if (src[i] === '{') depth++
        else if (src[i] === '}') depth--
        i++
      }
      continue
    }
    if (ch === quote) return i + 1
    i++
  }
  return src.length
}

function skipWhitespaceAndComments(src: string, idx: number): number {
  let i = idx
  while (i < src.length) {
    if (/\s/.test(src[i])) {
      i++
    } else if (src[i] === '/' && src[i + 1] === '/') {
      const nl = src.indexOf('\n', i + 2)
      i = nl < 0 ? src.length : nl + 1
    } else if (src[i] === '/' && src[i + 1] === '*') {
      const end = src.indexOf('*/', i + 2)
      i = end < 0 ? src.length : end + 2
    } else {
      break
    }
  }
  return i
}

function extractObjectLiteralKeys(src: string, openBraceIdx: number): { keys: Set<string>; hasSpread: boolean } {
  const keys = new Set<string>()
  let hasSpread = false
  let i = openBraceIdx + 1
  let expectKey = true

  while (i < src.length) {
    i = skipWhitespaceAndComments(src, i)
    if (i >= src.length) break
    const ch = src[i]
    if (ch === '}') break
    if (ch === ',') {
      expectKey = true
      i++
      continue
    }
    if (expectKey) {
      if (src.slice(i, i + 3) === '...') {
        hasSpread = true
        expectKey = false
        i += 3
        continue
      }
      const keyMatch = /^([A-Za-z_$][A-Za-z0-9_$]*|"[^"]+"|'[^']+')\s*(?=(?::|,|\}|\/\*|\/\/|\s))/.exec(src.slice(i))
      if (keyMatch) {
        const rawKey = keyMatch[1]
        const keyName = rawKey.startsWith("'") || rawKey.startsWith('"') ? rawKey.slice(1, -1) : rawKey
        keys.add(keyName)
        i += keyMatch[0].length
        i = skipWhitespaceAndComments(src, i)
        if (src[i] === ':') {
          expectKey = false
          i++
          continue
        }
        // Shorthand property `{ foo }`
        expectKey = false
        continue
      }
      expectKey = false
    }

    if (ch === "'" || ch === '"' || ch === '`') {
      i = skipString(src, i)
    } else if (ch === '{' || ch === '(' || ch === '[') {
      const close = ch === '{' ? '}' : ch === '(' ? ')' : ']'
      let depth = 1
      i++
      while (i < src.length && depth > 0) {
        if (src[i] === "'" || src[i] === '"' || src[i] === '`') {
          i = skipString(src, i)
          continue
        }
        if (src[i] === '/' && src[i + 1] === '/') {
          const nl = src.indexOf('\n', i + 2)
          i = nl < 0 ? src.length : nl + 1
          continue
        }
        if (src[i] === '/' && src[i + 1] === '*') {
          const end = src.indexOf('*/', i + 2)
          i = end < 0 ? src.length : end + 2
          continue
        }
        if (src[i] === ch) depth++
        else if (src[i] === close) depth--
        i++
      }
    } else {
      i++
    }
  }

  return { keys, hasSpread }
}

function findRepoRoot(): string {
  for (const start of [process.cwd(), dirname(fileURLToPath(import.meta.url))]) {
    let dir = resolve(start)
    while (true) {
      if (existsSync(join(dir, 'src', 'i18n', 'en.ts'))) return dir
      const parent = dirname(dir)
      if (parent === dir) break
      dir = parent
    }
  }
  throw new Error('Could not locate repo root containing src/i18n/en.ts')
}

function assertCallerPlaceholders(relDirs: readonly string[]): void {
  const repoRoot = findRepoRoot()
  const files: string[] = []
  for (const rel of relDirs) {
    collectTsFiles(join(repoRoot, rel), files)
  }
  assert.ok(files.length > 0, 'Expected at least one .ts file to scan for uiText() calls')

  const enUi = en.ui as Record<string, unknown>
  const mismatches: string[] = []
  const callRe = /\buiText\s*\(\s*(['"])([A-Za-z0-9_]+)\1/g

  for (const file of files) {
    const src = readFileSync(file, 'utf8')
    const relPath = relative(repoRoot, file)
    callRe.lastIndex = 0
    let m: RegExpExecArray | null
    while ((m = callRe.exec(src)) !== null) {
      const key = m[2]
      const val = enUi[key]
      if (typeof val !== 'string') {
        mismatches.push(`${relPath}: unknown or non-string uiText key "${key}"`)
        continue
      }
      const required = extractPlaceholders(val)
      let i = skipWhitespaceAndComments(src, m.index + m[0].length)
      if (src[i] === ')') {
        if (required.length > 0) {
          mismatches.push(`${relPath}: uiText('${key}') missing params {${required.join(', ')}}`)
        }
        continue
      }
      if (src[i] === ',') {
        i = skipWhitespaceAndComments(src, i + 1)
        if (src[i] === '{') {
          const { keys, hasSpread } = extractObjectLiteralKeys(src, i)
          if (!hasSpread) {
            const missing = required.filter((r) => !keys.has(r))
            if (missing.length > 0) {
              mismatches.push(`${relPath}: uiText('${key}', {...}) missing {${missing.join(', ')}}`)
            }
          }
        }
      }
    }
  }

  assert.deepEqual(mismatches, [], `uiText() caller placeholder mismatches:\n${mismatches.join('\n')}`)
}

test('uiText() callers provide all {placeholders} required by en.ts', () => {
  assertCallerPlaceholders(['src'])
})
