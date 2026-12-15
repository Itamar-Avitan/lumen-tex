// Fuzzy multi-token bibliography & label search engine for \cite{} and \ref{} completions.
import type { CitationEntry, LabelEntry } from '../protocol'
import type { Analysis } from './analysis'

export interface CiteDoc {
  key: string
  entry: CitationEntry | null
  bibLabel?: string
  keyN: string
  keyParts: string[]
  authors: string[]
  year: string
  titleWords: string[]
  titleN: string
  venueWords: string[]
}

export interface CiteHit {
  doc: CiteDoc
  key: string
  detail: string
  score: number
  citedCount: number
}

export interface LabelDoc {
  key: string
  entry: LabelEntry | null
  kind: string
  number: string
  keyN: string
  keyParts: string[]
  contextWords: string[]
  contextN: string
  kindWords: string[]
  fileLine: string
}

export interface LabelHit {
  doc: LabelDoc
  key: string
  detail: string
  score: number
}

const STOP_WORDS = new Set(['a', 'an', 'the', 'of', 'for', 'and', 'in', 'on', 'to', 'with'])
const VON_PARTICLES = new Set(['von', 'van', 'de', 'del', 'della', 'di', 'da', 'la', 'le', 'du', 'der', 'den', 'ter'])

/** Strips TeX accents/braces, runs NFKD combining-mark removal, lowercases, and collapses spaces. */
export function normalize(s: string): string {
  if (!s) return ''
  const stripped = s
    .replace(/\\(["'^`~=.])\s*\{?([A-Za-z])\}?/g, '$2')
    .replace(/\\([uvHckbdtr])(?:\s*\{|\s+)([A-Za-z])\}?/g, '$2')
    .replace(/\\(ss|ae|oe|aa|o|l)(?![A-Za-z])/gi, (_m, cmd: string) => {
      switch (cmd.toLowerCase()) {
        case 'ss':
          return 'ss'
        case 'ae':
          return 'ae'
        case 'oe':
          return 'oe'
        case 'aa':
          return 'a'
        case 'o':
          return 'o'
        case 'l':
          return 'l'
        default:
          return cmd
      }
    })
    .replace(/[{}]/g, '')
    .replace(/--/g, '-')

  return stripped
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim()
}

export function splitKeyParts(keyN: string): string[] {
  if (!keyN) return []
  return keyN.split(/[:_\-.]|(?<=\D)(?=\d)|(?<=\d)(?=\D)/).filter(Boolean)
}

function extractAuthors(raw: string): string[] {
  if (!raw) return []
  const parts = raw.split(/\s+and\s+/i)
  const out: string[] = []
  for (const part of parts) {
    const trimmed = part.trim()
    if (!trimmed) continue
    const comma = trimmed.indexOf(',')
    if (comma >= 0) {
      const last = normalize(trimmed.slice(0, comma))
      if (last) {
        out.push(last)
        for (const tok of last.split(/\s+/)) {
          if (tok && tok !== last && !VON_PARTICLES.has(tok)) out.push(tok)
        }
      }
    } else {
      const words = normalize(trimmed).split(/\s+/).filter(Boolean)
      if (words.length > 0) {
        const last = words[words.length - 1]
        out.push(last)
        if (words.length >= 2 && VON_PARTICLES.has(words[words.length - 2])) {
          out.push(`${words[words.length - 2]} ${last}`)
        }
      }
    }
  }
  return out
}

function tokenizeWords(s: string, dropStopWords: boolean): string[] {
  const n = normalize(s)
  if (!n) return []
  const words = n.split(/[^a-z0-9]+/).filter(Boolean)
  return dropStopWords ? words.filter((w) => !STOP_WORDS.has(w)) : words
}

function buildCiteDoc(entry: CitationEntry): CiteDoc {
  const keyN = normalize(entry.key)
  const titleN = normalize(entry.title)
  return {
    key: entry.key,
    entry,
    keyN,
    keyParts: splitKeyParts(keyN),
    authors: extractAuthors(entry.author),
    year: normalize(entry.year).replace(/[^0-9]/g, ''),
    titleWords: tokenizeWords(entry.title, true),
    titleN,
    venueWords: tokenizeWords(entry.venue, false)
  }
}

const citeIndexCache = new WeakMap<readonly CitationEntry[], CiteDoc[]>()

export function citeIndex(
  citations: readonly CitationEntry[],
  analysis?: Analysis | null
): CiteDoc[] {
  let base = citeIndexCache.get(citations)
  if (!base) {
    base = citations.map(buildCiteDoc)
    citeIndexCache.set(citations, base)
  }
  if (!analysis || analysis.citations.size === 0) return base

  const seen = new Set(base.map((d) => d.key))
  const extras: CiteDoc[] = []
  for (const [key, bibLabel] of analysis.citations) {
    if (seen.has(key)) continue
    seen.add(key)
    const keyN = normalize(key)
    extras.push({
      key,
      entry: null,
      bibLabel,
      keyN,
      keyParts: splitKeyParts(keyN),
      authors: [],
      year: '',
      titleWords: [],
      titleN: '',
      venueWords: []
    })
  }
  return extras.length > 0 ? [...base, ...extras] : base
}

/** O(min(|a|, |b|)), zero-allocation check for Damerau-Levenshtein distance <= 1. */
export function damerauLevenshteinAtMost1(a: string, b: string): boolean {
  const la = a.length
  const lb = b.length
  const diff = la - lb
  if (diff > 1 || diff < -1) return false
  if (a === b) return true

  if (la === lb) {
    let i = 0
    while (i < la && a.charCodeAt(i) === b.charCodeAt(i)) i += 1
    if (i === la) return true
    // Adjacent transposition?
    if (
      i + 1 < la &&
      a.charCodeAt(i) === b.charCodeAt(i + 1) &&
      a.charCodeAt(i + 1) === b.charCodeAt(i)
    ) {
      let j = i + 2
      while (j < la && a.charCodeAt(j) === b.charCodeAt(j)) j += 1
      return j === la
    }
    // Single substitution?
    let j = i + 1
    while (j < la && a.charCodeAt(j) === b.charCodeAt(j)) j += 1
    return j === la
  }

  // Insertion/deletion of 1 character
  const shorter = la < lb ? a : b
  const longer = la < lb ? b : a
  let i = 0
  let j = 0
  let skipped = false
  while (i < shorter.length && j < longer.length) {
    if (shorter.charCodeAt(i) === longer.charCodeAt(j)) {
      i += 1
      j += 1
    } else if (!skipped) {
      skipped = true
      j += 1
    } else {
      return false
    }
  }
  return true
}

function subseqMatch(haystack: string, needle: string): boolean {
  if (!needle) return true
  let ni = 0
  for (let hi = 0; hi < haystack.length && ni < needle.length; hi += 1) {
    if (haystack.charCodeAt(hi) === needle.charCodeAt(ni)) ni += 1
  }
  return ni === needle.length
}

function formatCiteDetail(doc: CiteDoc): string {
  if (!doc.entry) return doc.bibLabel ? `[${doc.bibLabel}]` : 'citation'
  const c = doc.entry
  const firstAuthor = c.author
    ? c.author.split(/\s+and\s+/i)[0]?.split(',')[0]?.trim().split(/\s+/).pop() ?? ''
    : ''
  const parts = [c.number ? `[${c.number}]` : null, firstAuthor || null, c.year || null].filter(Boolean)
  return parts.join(' · ') || c.type || 'citation'
}

export function searchCitations(
  docs: readonly CiteDoc[],
  query: string,
  excludeKeys: ReadonlySet<string> = new Set(),
  citedCounts?: ReadonlyMap<string, number>,
  limit = 60
): CiteHit[] {
  const qNorm = normalize(query)
  const tokens = qNorm ? qNorm.split(' ').filter(Boolean) : []

  if (tokens.length === 0) {
    const out: CiteHit[] = []
    for (const doc of docs) {
      if (excludeKeys.has(doc.key)) continue
      const citedCount = citedCounts?.get(doc.key) ?? 0
      out.push({ doc, key: doc.key, detail: formatCiteDetail(doc), score: citedCount, citedCount })
    }
    out.sort((a, b) => b.citedCount - a.citedCount || a.key.localeCompare(b.key))
    return out.slice(0, limit)
  }

  const hits: CiteHit[] = []
  for (let i = 0; i < docs.length; i += 1) {
    const doc = docs[i]
    if (excludeKeys.has(doc.key)) continue

    const citedCount = citedCounts?.get(doc.key) ?? 0
    if (doc.keyN === qNorm) {
      hits.push({
        doc,
        key: doc.key,
        detail: formatCiteDetail(doc),
        score: 100 + (citedCount > 0 ? 1.5 : 0),
        citedCount
      })
      continue
    }

    let total = 0
    let rejected = false
    const fieldsHit = new Set<string>()

    for (let ti = 0; ti < tokens.length; ti += 1) {
      const t = tokens[ti]
      let best = 0
      let bestField = ''

      if (doc.keyN.startsWith(t)) {
        best = 10
        bestField = 'key'
      }

      if (best < 10) {
        const authors = doc.authors
        for (let ai = 0; ai < authors.length; ai += 1) {
          if (authors[ai].startsWith(t)) {
            const s = ai === 0 ? 11 : 9
            if (s > best) {
              best = s
              bestField = 'author'
            }
            if (ai === 0) break
          }
        }
      }

      if (best < 9 && doc.year) {
        if (t.length === 4 && /^\d{4}$/.test(t) && doc.year === t) {
          best = 9
          bestField = 'year'
        } else if ((t.length === 2 || t.length === 3) && /^\d{2,3}$/.test(t) && doc.year.startsWith(t)) {
          if (5 > best) {
            best = 5
            bestField = 'year'
          }
        }
      }

      if (best < 8) {
        const kp = doc.keyParts
        for (let ki = 0; ki < kp.length; ki += 1) {
          if (kp[ki].startsWith(t)) {
            best = 8
            bestField = 'key'
            break
          }
        }
      }

      if (best < 6) {
        const tw = doc.titleWords
        for (let wi = 0; wi < tw.length; wi += 1) {
          if (tw[wi].startsWith(t)) {
            best = 6
            bestField = 'title'
            break
          }
        }
      }

      if (best < 4 && t.length >= 3 && doc.titleN.includes(t)) {
        best = 4
        bestField = 'title'
      }

      if (best < 3) {
        const vw = doc.venueWords
        for (let vi = 0; vi < vw.length; vi += 1) {
          if (vw[vi].startsWith(t)) {
            best = 3
            bestField = 'venue'
            break
          }
        }
      }

      if (best < 3 && t.length >= 5) {
        let typoHit = false
        for (let ai = 0; ai < doc.authors.length; ai += 1) {
          if (damerauLevenshteinAtMost1(t, doc.authors[ai])) {
            typoHit = true
            break
          }
        }
        if (!typoHit) {
          for (let wi = 0; wi < doc.titleWords.length; wi += 1) {
            if (damerauLevenshteinAtMost1(t, doc.titleWords[wi])) {
              typoHit = true
              break
            }
          }
        }
        if (!typoHit) {
          for (let ki = 0; ki < doc.keyParts.length; ki += 1) {
            if (damerauLevenshteinAtMost1(t, doc.keyParts[ki])) {
              typoHit = true
              break
            }
          }
        }
        if (typoHit) {
          best = 3
          bestField = 'typo'
        }
      }

      if (best < 2 && subseqMatch(doc.keyN, t)) {
        best = 2
        bestField = 'key'
      }

      if (best === 0) {
        rejected = true
        break
      }
      total += best
      fieldsHit.add(bestField)
    }

    if (rejected) continue
    if (fieldsHit.size >= 2) total += 3
    if (citedCount > 0) total += 1.5

    hits.push({
      doc,
      key: doc.key,
      detail: formatCiteDetail(doc),
      score: total,
      citedCount
    })
  }

  hits.sort((a, b) => b.score - a.score || b.doc.year.localeCompare(a.doc.year) || a.key.localeCompare(b.key))
  return hits.slice(0, limit)
}

const PREFIX_KIND: Record<string, string> = {
  fig: 'figure',
  figure: 'figure',
  tab: 'table',
  table: 'table',
  eq: 'equation',
  eqn: 'equation',
  equation: 'equation',
  sec: 'section',
  subsec: 'section',
  section: 'section',
  chap: 'chapter',
  ch: 'chapter',
  alg: 'algorithm',
  lst: 'listing',
  thm: 'theorem',
  lem: 'theorem',
  prop: 'theorem',
  def: 'theorem'
}

const KIND_SYNONYMS: Record<string, string[]> = {
  figure: ['fig', 'figure', 'figures'],
  table: ['tab', 'table', 'tables'],
  equation: ['eq', 'eqn', 'equation', 'equations'],
  section: ['sec', 'section', 'sections', 'subsec'],
  chapter: ['chap', 'chapter'],
  algorithm: ['alg', 'algorithm'],
  listing: ['lst', 'listing'],
  theorem: ['thm', 'theorem', 'lemma', 'proposition', 'definition']
}

function inferLabelKind(name: string, analysisKind?: string): string {
  if (analysisKind && analysisKind !== 'other') return analysisKind
  const prefix = name.split(/[:_-]/)[0]?.toLowerCase() ?? ''
  return PREFIX_KIND[prefix] ?? analysisKind ?? 'other'
}

function buildLabelDoc(entry: LabelEntry, analysisKind?: string): LabelDoc {
  const keyN = normalize(entry.name)
  const kind = inferLabelKind(entry.name, analysisKind)
  const loc = entry.rel ?? entry.file
  const fileLine = loc ? `${loc}:${entry.line}` : ''
  return {
    key: entry.name,
    entry,
    kind,
    number: entry.number ?? '',
    keyN,
    keyParts: splitKeyParts(keyN),
    contextWords: tokenizeWords(entry.context, true),
    contextN: normalize(entry.context),
    kindWords: KIND_SYNONYMS[kind] ?? (kind !== 'other' ? [kind] : []),
    fileLine
  }
}

const labelIndexCache = new WeakMap<readonly LabelEntry[], LabelDoc[]>()

export function labelIndex(labels: readonly LabelEntry[], analysis?: Analysis | null): LabelDoc[] {
  let base = labelIndexCache.get(labels)
  if (!base) {
    base = labels.map((l) => buildLabelDoc(l, analysis?.labels.get(l.name)?.kind))
    labelIndexCache.set(labels, base)
  }
  if (!analysis || analysis.labels.size === 0) return base

  const seen = new Set(base.map((d) => d.key))
  const extras: LabelDoc[] = []
  for (const [name, target] of analysis.labels) {
    if (seen.has(name)) continue
    seen.add(name)
    const keyN = normalize(name)
    const kind = inferLabelKind(name, target.kind)
    extras.push({
      key: name,
      entry: null,
      kind,
      number: target.number,
      keyN,
      keyParts: splitKeyParts(keyN),
      contextWords: [],
      contextN: '',
      kindWords: KIND_SYNONYMS[kind] ?? (kind !== 'other' ? [kind] : []),
      fileLine: ''
    })
  }
  return extras.length > 0 ? [...base, ...extras] : base
}

function formatLabelDetail(doc: LabelDoc): string {
  const kindTitle = doc.kind !== 'other' ? `${doc.kind[0].toUpperCase()}${doc.kind.slice(1)}` : ''
  const numPart = doc.number ? (kindTitle ? `${kindTitle} ${doc.number}` : `#${doc.number}`) : kindTitle
  const parts = [numPart || null, doc.fileLine || null].filter(Boolean)
  return parts.join(' · ') || 'label'
}

export function searchLabels(
  docs: readonly LabelDoc[],
  query: string,
  refCmd = 'ref',
  limit = 60
): LabelHit[] {
  const qNorm = normalize(query)
  const tokens = qNorm ? qNorm.split(' ').filter(Boolean) : []
  const isEqRef = refCmd === 'eqref'

  if (tokens.length === 0) {
    const out = docs.map((doc) => ({
      doc,
      key: doc.key,
      detail: formatLabelDetail(doc),
      score: isEqRef && doc.kind === 'equation' ? 4 : 0
    }))
    out.sort((a, b) => b.score - a.score || a.key.localeCompare(b.key))
    return out.slice(0, limit)
  }

  const firstKindMatch = PREFIX_KIND[tokens[0]] ?? null
  const hits: LabelHit[] = []

  for (let i = 0; i < docs.length; i += 1) {
    const doc = docs[i]
    if (doc.keyN === qNorm) {
      let score = 100
      if (isEqRef && doc.kind === 'equation') score += 4
      hits.push({ doc, key: doc.key, detail: formatLabelDetail(doc), score })
      continue
    }

    let total = 0
    let rejected = false
    const fieldsHit = new Set<string>()

    for (let ti = 0; ti < tokens.length; ti += 1) {
      const t = tokens[ti]
      let best = 0
      let bestField = ''

      if (doc.keyN.startsWith(t)) {
        best = 10
        bestField = 'key'
      }
      if (best < 8) {
        for (let ki = 0; ki < doc.keyParts.length; ki += 1) {
          if (doc.keyParts[ki].startsWith(t)) {
            best = 8
            bestField = 'key'
            break
          }
        }
      }
      if (best < 7 && doc.number && normalize(doc.number) === t) {
        best = 7
        bestField = 'number'
      }
      if (best < 6) {
        for (let wi = 0; wi < doc.contextWords.length; wi += 1) {
          if (doc.contextWords[wi].startsWith(t)) {
            best = 6
            bestField = 'context'
            break
          }
        }
      }
      if (best < 5 && doc.kindWords.some((k) => k === t || k.startsWith(t))) {
        best = 5
        bestField = 'kind'
      }
      if (best < 4 && t.length >= 3 && doc.contextN.includes(t)) {
        best = 4
        bestField = 'context'
      }
      if (best < 3 && t.length >= 5) {
        const typoHit =
          doc.contextWords.some((w) => damerauLevenshteinAtMost1(t, w)) ||
          doc.keyParts.some((p) => damerauLevenshteinAtMost1(t, p))
        if (typoHit) {
          best = 3
          bestField = 'typo'
        }
      }
      if (best < 2 && subseqMatch(doc.keyN, t)) {
        best = 2
        bestField = 'key'
      }

      if (best === 0) {
        rejected = true
        break
      }
      total += best
      fieldsHit.add(bestField)
    }

    if (rejected) continue
    if (fieldsHit.size >= 2) total += 3
    if (isEqRef && doc.kind === 'equation') total += 4
    if (firstKindMatch && doc.kind === firstKindMatch) total += 3

    hits.push({
      doc,
      key: doc.key,
      detail: formatLabelDetail(doc),
      score: total
    })
  }

  hits.sort((a, b) => b.score - a.score || a.key.localeCompare(b.key))
  return hits.slice(0, limit)
}

/** Returns even-length ascending [from, to, ...] highlight ranges on `key` for CM6 CompletionResult.getMatch. */
export function matchRangesOnKey(key: string, query: string): number[] {
  const tokens = normalize(query).split(' ').filter(Boolean)
  if (tokens.length === 0 || !key) return []
  const lower = key.toLowerCase()
  const intervals: Array<[number, number]> = []

  for (const tok of tokens) {
    const idx = lower.indexOf(tok)
    if (idx >= 0) {
      intervals.push([idx, idx + tok.length])
      continue
    }
    // Subsequence fallback
    const sub: Array<[number, number]> = []
    let ti = 0
    for (let ki = 0; ki < lower.length && ti < tok.length; ki += 1) {
      if (lower.charCodeAt(ki) === tok.charCodeAt(ti)) {
        sub.push([ki, ki + 1])
        ti += 1
      }
    }
    if (ti === tok.length) intervals.push(...sub)
  }

  if (intervals.length === 0) return []
  intervals.sort((a, b) => a[0] - b[0] || a[1] - b[1])
  const merged: Array<[number, number]> = []
  for (const iv of intervals) {
    const prev = merged[merged.length - 1]
    if (prev && iv[0] <= prev[1]) prev[1] = Math.max(prev[1], iv[1])
    else merged.push([iv[0], iv[1]])
  }
  const out: number[] = []
  for (const [s, e] of merged) out.push(s, e)
  return out
}
