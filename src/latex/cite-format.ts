// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Itamar Avitan and Lumen TeX contributors.

/**
 * Context-aware LaTeX citation formatting and DOI/arXiv paste behavior helpers.
 *
 * Key invariants:
 * - Never double-wraps when inserting or converting a citation inside an existing
 *   `\cite{...}`, `\citep{...}`, `\citet{...}`, `\parencite{...}`, `\textcite{...}`,
 *   `\autocite{...}`, etc. — always inserts only the BibTeX key (with `, ` if needed).
 * - Outside an existing citation command, respects the user's `citeFormat` +
 *   `citeCustomWrapper` settings and `doiPasteBehavior` (`wrap` | `key-only` | `bib-only`).
 */

export type CiteFormatPreset =
  | 'cite'
  | 'citep'
  | 'citet'
  | 'citealp'
  | 'parencite'
  | 'textcite'
  | 'autocite'
  | 'key'
  | 'custom'

export type DoiPasteBehavior = 'wrap' | 'key-only' | 'bib-only'

export interface CiteFormatSettings {
  citeFormat: CiteFormatPreset
  citeCustomWrapper: string
  doiPasteBehavior: DoiPasteBehavior
}

export const DEFAULT_CITE_FORMAT_SETTINGS: CiteFormatSettings = {
  citeFormat: 'cite',
  citeCustomWrapper: '\\citep{{key}}',
  doiPasteBehavior: 'wrap'
}

const VALID_CITE_FORMATS = new Set<string>([
  'cite',
  'citep',
  'citet',
  'citealp',
  'parencite',
  'textcite',
  'autocite',
  'key',
  'custom'
])

const VALID_DOI_BEHAVIORS = new Set<string>(['wrap', 'key-only', 'bib-only'])

export function normalizeCiteFormatSettings(raw?: Record<string, unknown> | null): CiteFormatSettings {
  const citeFormat =
    raw && typeof raw.citeFormat === 'string' && VALID_CITE_FORMATS.has(raw.citeFormat)
      ? (raw.citeFormat as CiteFormatPreset)
      : DEFAULT_CITE_FORMAT_SETTINGS.citeFormat
  const citeCustomWrapper =
    raw && typeof raw.citeCustomWrapper === 'string' && raw.citeCustomWrapper.trim()
      ? raw.citeCustomWrapper.trim()
      : DEFAULT_CITE_FORMAT_SETTINGS.citeCustomWrapper
  const doiPasteBehavior =
    raw && typeof raw.doiPasteBehavior === 'string' && VALID_DOI_BEHAVIORS.has(raw.doiPasteBehavior)
      ? (raw.doiPasteBehavior as DoiPasteBehavior)
      : DEFAULT_CITE_FORMAT_SETTINGS.doiPasteBehavior
  return { citeFormat, citeCustomWrapper, doiPasteBehavior }
}

/** Matches any standard or custom LaTeX citation command ending right before `{`. */
const CITE_CMD_BEFORE_BRACE_RE = /\\(?:[A-Za-z]*[Cc]ite[A-Za-z]*\*?|nocite)(?:\s*\[[^\]]*\])*\s*$/

export interface CiteBraceContext {
  inside: boolean
  /** True when another citation key immediately precedes `from` without a separating comma. */
  needsLeadingComma: boolean
  /** Name of the enclosing command (e.g. `citep`), if `inside` is true. */
  command?: string
}

function isEscapedAt(text: string, idx: number): boolean {
  let slashes = 0
  for (let i = idx - 1; i >= 0 && text[i] === '\\'; i -= 1) slashes += 1
  return slashes % 2 === 1
}

/**
 * Checks whether the range `[from, to]` in `docText` lies inside the braced key list of
 * an enclosing `\cite...{...}` command (such as `\citep{...}`, `\citet{...}`, `\parencite[see][]{...}`).
 */
export function detectCiteBraceContext(docText: string, from: number, to = from): CiteBraceContext {
  const clampedFrom = Math.max(0, Math.min(docText.length, from))
  const clampedTo = Math.max(clampedFrom, Math.min(docText.length, to))

  // Bound backward scan to avoid scanning megabytes on huge documents (max 2000 chars or double newline)
  const scanStart = Math.max(0, clampedFrom - 2000)

  // Walk backwards from `clampedFrom` tracking `{`/`}` depth to find the nearest unclosed `{`
  let depth = 0
  let openBraceIdx = -1
  for (let i = clampedFrom - 1; i >= scanStart; i -= 1) {
    const ch = docText[i]
    if (ch === '\n' && i > 0 && docText[i - 1] === '\n') break
    if (ch === '}' && !isEscapedAt(docText, i)) {
      depth += 1
      continue
    }
    if (ch === '{' && !isEscapedAt(docText, i)) {
      if (depth === 0) {
        openBraceIdx = i
        break
      }
      depth -= 1
    }
  }

  if (openBraceIdx < 0) return { inside: false, needsLeadingComma: false }

  // Verify the range `[from, to]` does not cross out of this braced group
  let innerDepth = 0
  for (let i = clampedFrom; i < clampedTo; i += 1) {
    const ch = docText[i]
    if (ch === '{' && !isEscapedAt(docText, i)) innerDepth += 1
    else if (ch === '}' && !isEscapedAt(docText, i)) {
      if (innerDepth === 0) return { inside: false, needsLeadingComma: false }
      innerDepth -= 1
    }
  }

  // Check if text before `{` ends with a citation command (with optional [...] args)
  const beforeBrace = docText.slice(Math.max(0, openBraceIdx - 200), openBraceIdx)
  // Guard against commented-out command on the same line
  const lastNl = beforeBrace.lastIndexOf('\n')
  const linePrefix = lastNl >= 0 ? beforeBrace.slice(lastNl + 1) : beforeBrace
  let commentPos = -1
  for (let i = 0; i < linePrefix.length; i += 1) {
    if (linePrefix[i] === '%' && !isEscapedAt(linePrefix, i)) {
      commentPos = i
      break
    }
  }
  if (commentPos >= 0) return { inside: false, needsLeadingComma: false }

  const cmdMatch = CITE_CMD_BEFORE_BRACE_RE.exec(beforeBrace)
  if (!cmdMatch) return { inside: false, needsLeadingComma: false }

  const cmdNameMatch = /\\([A-Za-z]+\*?)/.exec(cmdMatch[0])
  const contentBeforeFrom = docText.slice(openBraceIdx + 1, clampedFrom)
  const trimmedBefore = contentBeforeFrom.trimEnd()
  const needsLeadingComma = trimmedBefore.length > 0 && !trimmedBefore.endsWith(',')

  return {
    inside: true,
    needsLeadingComma,
    command: cmdNameMatch?.[1]
  }
}

/**
 * Formats one or more BibTeX keys with a user-supplied custom wrapper string.
 * Supports natural conventions cleanly:
 * - `\citep{{key}}` -> `\citep{k1}`
 * - `\citep{key}` -> `\citep{k1}` (preserves LaTeX braces after `\cmd` or `]`)
 * - `\parencite[see][]{key}` -> `\parencite[see][]{k1}`
 * - `\mycite` or `mycite` (command name without placeholder) -> `\mycite{k1}`
 * - `[@{key}]` or `{key}` -> `[@k1]` or `k1`
 */
export function formatCustomCiteWrapper(template: string, keysJoined: string): string {
  const raw = template.trim()
  if (!raw) return `\\cite{${keysJoined}}`

  // 1. Explicit double-brace LaTeX placeholder `{{key}}` -> `{keys}`
  if (/\{\{\s*key\s*\}\}/i.test(raw)) {
    return raw.replace(/\{\{\s*key\s*\}\}/gi, () => `{${keysJoined}}`)
  }

  // 2. LaTeX command with single-brace `{key}` right after `\cmd` or `[...]` -> preserve braces `\cmd{keys}`
  if (/(\\[A-Za-z@]+\*?(?:\s*\[[^\]]*\])*\s*)\{\s*key\s*\}/i.test(raw)) {
    return raw.replace(/(\\[A-Za-z@]+\*?(?:\s*\[[^\]]*\])*\s*)\{\s*key\s*\}/gi, (_m, prefix: string) => `${prefix}{${keysJoined}}`)
  }

  // 3. Generic `{key}` placeholder (e.g. `[@{key}]` or `{key}`)
  if (/\{\s*key\s*\}/i.test(raw)) {
    return raw.replace(/\{\s*key\s*\}/gi, () => keysJoined)
  }

  // 4. `$key` placeholder
  if (/\$key\b/i.test(raw)) {
    return raw.replace(/\$key\b/gi, () => keysJoined)
  }

  // 5. Bare LaTeX command name like `\citep`, `citep`, `\parencite[see][]`
  const withSlash = raw.startsWith('\\') ? raw : `\\${raw}`
  return `${withSlash}{${keysJoined}}`
}

/** Formats `keys` outside an existing `\cite{...}` command according to `settings`. */
export function formatCitationWithSettings(
  keys: string | readonly string[],
  settings: Pick<CiteFormatSettings, 'citeFormat' | 'citeCustomWrapper'>
): string {
  const joined = Array.isArray(keys) ? keys.join(', ') : String(keys)
  switch (settings.citeFormat) {
    case 'cite':
      return `\\cite{${joined}}`
    case 'citep':
      return `\\citep{${joined}}`
    case 'citet':
      return `\\citet{${joined}}`
    case 'citealp':
      return `\\citealp{${joined}}`
    case 'parencite':
      return `\\parencite{${joined}}`
    case 'textcite':
      return `\\textcite{${joined}}`
    case 'autocite':
      return `\\autocite{${joined}}`
    case 'key':
      return joined
    case 'custom':
      return formatCustomCiteWrapper(settings.citeCustomWrapper, joined)
  }
}

/** Returns a short human preview of the active citation format (e.g. `\citep{…}`, `key`, `.bib`). */
export function describeCiteFormatPreview(
  settings: CiteFormatSettings,
  opts?: { forDoiPaste?: boolean; insideCiteBraces?: boolean }
): string {
  if (opts?.forDoiPaste) {
    if (settings.doiPasteBehavior === 'bib-only') return '.bib'
    if (settings.doiPasteBehavior === 'key-only' || opts.insideCiteBraces) return 'key'
  } else if (opts?.insideCiteBraces) {
    return 'key'
  }
  const sample = formatCitationWithSettings('…', settings)
  return sample === '…' ? 'key' : sample
}

/**
 * Computes the exact replacement text (or `null` when `doiPasteBehavior === 'bib-only'`)
 * for inserting `keys` at `[from, to]` in `docText`.
 */
export function computeCitationInsertion(opts: {
  docText: string
  from: number
  to: number
  keys: string | readonly string[]
  settings: CiteFormatSettings
  source: 'doi-paste' | 'cite-modal' | 'zotero'
}): { insert: string | null; insideCite: boolean } {
  const joined = Array.isArray(opts.keys) ? opts.keys.join(', ') : String(opts.keys)
  const ctx = detectCiteBraceContext(opts.docText, opts.from, opts.to)

  if (opts.source === 'doi-paste') {
    if (opts.settings.doiPasteBehavior === 'bib-only') {
      return { insert: null, insideCite: ctx.inside }
    }
    if (ctx.inside || opts.settings.doiPasteBehavior === 'key-only') {
      return {
        insert: ctx.inside && ctx.needsLeadingComma ? `, ${joined}` : joined,
        insideCite: ctx.inside
      }
    }
    return {
      insert: formatCitationWithSettings(joined, opts.settings),
      insideCite: false
    }
  }

  // Cite Modal / Zotero picker: always insert bare key inside an existing \cite*{...}
  if (ctx.inside) {
    return {
      insert: ctx.needsLeadingComma ? `, ${joined}` : joined,
      insideCite: true
    }
  }
  return {
    insert: formatCitationWithSettings(joined, opts.settings),
    insideCite: false
  }
}
