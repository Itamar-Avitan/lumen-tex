// Cite Anything (#1): resolve DOI, arXiv ID/URL, and OpenReview URL into normalized,
// deduplicated BibTeX entries for Lumen TeX. Zero runtime npm deps; never uses eval.
import type { OrcaWorkerApi } from 'orca/worker'
import type { CitationEntry, Loc } from '../../src/protocol'
import { bibText, parseBibText } from '../tex/project'
import {
  probeZoteroStatus,
  zoteroPick,
  zoteroSyncCollection,
  type ZoteroBibDeps,
  type ZoteroResolvedTarget
} from './zotero'

const DEFAULT_TIMEOUT_MS = 12_000
const MAX_BIB_RESPONSE_BYTES = 2 * 1024 * 1024
const USER_AGENT = 'LumenTeX/1.2.1 (https://github.com/Itamar-Avitan/lumen-tex)'

const TITLE_STOPWORDS = new Set([
  'a', 'an', 'the', 'on', 'of', 'in', 'for', 'to', 'with', 'and', 'or', 'by', 'from', 'via', 'towards', 'toward', 'using', 'into'
])

export type ParsedBibIdentifier =
  | { kind: 'doi'; doi: string }
  | { kind: 'arxiv'; arxivId: string }
  | { kind: 'openreview'; noteId: string }

export interface BibResolveResult {
  ok: boolean
  bibtex?: string
  key?: string
  duplicateOf?: string
  summary?: string
  bibFile?: string
  message?: string
}

export interface CrossrefSearchItem {
  doi?: string
  title: string
  authors: string
  year?: string
  venue?: string
  bibtex?: string
  key?: string
}

export interface BibSearchResult {
  ok: boolean
  results: CrossrefSearchItem[]
  message?: string
}

export function normalizeDoi(raw: string): string {
  return raw
    .trim()
    .replace(/^https?:\/\/(?:dx\.)?doi\.org\//i, '')
    .replace(/^doi:\s*/i, '')
    .replace(/[.,;>]+$/, '')
    .trim()
}

export function canonicalArxivId(raw: string): string {
  return raw
    .trim()
    .replace(/^arXiv:\s*/i, '')
    .replace(/v\d+$/i, '')
    .toLowerCase()
}

export function normalizeTitleForDedup(title: string): string {
  return bibText(title)
    .normalize('NFKD')
    .replace(/\p{Diacritic}/gu, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
}

export function parseIdentifier(raw: string): ParsedBibIdentifier | null {
  if (typeof raw !== 'string') return null
  const text = raw.trim().replace(/^<|>$/g, '').trim()
  if (!text || text.length > 512) return null

  // 1. OpenReview URL
  const orMatch = /^https?:\/\/(?:www\.)?openreview\.net\/(?:forum|pdf)\?[^\s#]*?\bid=([A-Za-z0-9_-]{4,64})\b/i.exec(text)
  if (orMatch) {
    return { kind: 'openreview', noteId: orMatch[1] }
  }

  // 2. arXiv URL
  const arxivUrlMatch = /^https?:\/\/(?:www\.)?arxiv\.org\/(?:abs|pdf|html)\/([A-Za-z-]+\/\d{7}(?:v\d+)?|\d{4}\.\d{4,5}(?:v\d+)?)(?:\.pdf)?(?:[?#].*)?$/i.exec(text)
  if (arxivUrlMatch) {
    return { kind: 'arxiv', arxivId: arxivUrlMatch[1] }
  }

  // 3. arXiv: prefix or bare arXiv ID (YYMM.NNNNN[vN])
  const arxivPrefixMatch = /^arXiv:\s*([A-Za-z-]+\/\d{7}(?:v\d+)?|\d{4}\.\d{4,5}(?:v\d+)?)$/i.exec(text)
  if (arxivPrefixMatch) {
    return { kind: 'arxiv', arxivId: arxivPrefixMatch[1] }
  }
  if (/^\d{4}\.\d{4,5}(?:v\d+)?$/.test(text)) {
    return { kind: 'arxiv', arxivId: text }
  }

  // 4. DOI URL, doi: prefix, or bare DOI (10.xxxx/...)
  const doiUrlMatch = /^https?:\/\/(?:dx\.)?doi\.org\/(10\.\d{4,9}\/[^\s"<>]+)$/i.exec(text)
  if (doiUrlMatch) {
    return { kind: 'doi', doi: normalizeDoi(doiUrlMatch[1]) }
  }
  const doiPrefixMatch = /^doi:\s*(10\.\d{4,9}\/[^\s"<>]+)$/i.exec(text)
  if (doiPrefixMatch) {
    return { kind: 'doi', doi: normalizeDoi(doiPrefixMatch[1]) }
  }
  if (/^10\.\d{4,9}\/[^\s"<>]+$/.test(text)) {
    return { kind: 'doi', doi: normalizeDoi(text) }
  }

  return null
}

function asciiLowerAlphaNum(value: string): string {
  return value
    .normalize('NFKD')
    .replace(/\p{Diacritic}/gu, '')
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '')
}

function firstAuthorLastName(authorField: string): string {
  const clean = bibText(authorField)
  if (!clean) return 'unknown'
  const firstAuthor = clean.split(/\s+and\s+/i)[0]?.trim() ?? ''
  if (!firstAuthor) return 'unknown'
  if (firstAuthor.includes(',')) {
    const last = asciiLowerAlphaNum(firstAuthor.split(',')[0] ?? '')
    return last || 'unknown'
  }
  const parts = firstAuthor.split(/\s+/).filter(Boolean)
  const last = asciiLowerAlphaNum(parts[parts.length - 1] ?? '')
  return last || 'unknown'
}

function firstTitleWord(titleField: string): string {
  const clean = bibText(titleField)
    .normalize('NFKD')
    .replace(/\p{Diacritic}/gu, '')
  const words = clean.split(/[^A-Za-z0-9]+/).map((w) => w.toLowerCase()).filter(Boolean)
  if (words.length === 0) return ''
  const nonStop = words.find((w) => !TITLE_STOPWORDS.has(w))
  return (nonStop ?? words[0]).replace(/[^a-z0-9]/g, '')
}

export function buildNormalizedBibKey(
  entry: { author?: string; year?: string; title?: string },
  existingKeys?: ReadonlySet<string>
): string {
  const authorPart = firstAuthorLastName(entry.author ?? '')
  const yearMatch = /\b(\d{4})\b/.exec(entry.year ?? '')
  const yearPart = yearMatch ? yearMatch[1] : ''
  const wordPart = firstTitleWord(entry.title ?? '')
  const base = `${authorPart}${yearPart}${wordPart}` || 'ref'
  if (!existingKeys || !existingKeys.has(base)) return base
  for (let i = 1; i < 26; i += 1) {
    const candidate = `${base}${String.fromCharCode(97 + i)}`
    if (!existingKeys.has(candidate)) return candidate
  }
  let n = 2
  while (existingKeys.has(`${base}${n}`)) n += 1
  return `${base}${n}`
}

export function rewriteBibKey(bibtex: string, newKey: string): string {
  return bibtex.replace(/^(\s*@\w+\s*[{(]\s*)[^,\s{}]+(\s*,)/m, `$1${newKey}$2`)
}

export function findDuplicateCitation(
  candidate: Partial<CitationEntry>,
  existing: ReadonlyArray<CitationEntry>
): CitationEntry | null {
  const candDoi = candidate.doi ? normalizeDoi(candidate.doi).toLowerCase() : ''
  const candArxiv = candidate.arxiv ? canonicalArxivId(candidate.arxiv) : ''
  const candTitle = candidate.title ? normalizeTitleForDedup(candidate.title) : ''

  for (const item of existing) {
    if (candDoi && item.doi && normalizeDoi(item.doi).toLowerCase() === candDoi) {
      return item
    }
    if (candArxiv && item.arxiv && canonicalArxivId(item.arxiv) === candArxiv) {
      return item
    }
    if (candTitle && candTitle.length >= 10 && item.title) {
      const itemTitle = normalizeTitleForDedup(item.title)
      if (itemTitle && itemTitle === candTitle) {
        return item
      }
    }
  }
  return null
}

export function formatCitationSummary(entry: Partial<CitationEntry>): string {
  const authors = (entry.author ?? '')
    .split(/\s+and\s+/i)
    .map((s) => s.trim())
    .filter(Boolean)
  let authorLabel = ''
  if (authors.length > 0) {
    const first = firstAuthorLastName(authors[0])
    const cap = first.charAt(0).toUpperCase() + first.slice(1)
    authorLabel = authors.length > 1 ? `${cap} et al.` : cap
  }
  const parts = [authorLabel, entry.year?.trim(), entry.venue?.trim() || entry.title?.trim()].filter(Boolean)
  return parts.join(', ').slice(0, 120) || entry.key || 'Citation'
}

function escapeBibValue(value: string): string {
  return value.replace(/\r?\n/g, ' ').replace(/\s+/g, ' ').trim()
}

function decodeXmlEntities(value: string): string {
  return value
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, num: string) => String.fromCodePoint(Number(num)))
    .replace(/&#x([0-9a-f]+);/gi, (_, hex: string) => String.fromCodePoint(Number.parseInt(hex, 16)))
}

function xmlTag(xml: string, tagName: string): string {
  const escaped = tagName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const m = new RegExp(`<${escaped}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${escaped}>`, 'i').exec(xml)
  return m ? decodeXmlEntities(m[1]).replace(/\s+/g, ' ').trim() : ''
}

function xmlAllTags(xml: string, tagName: string): string[] {
  const escaped = tagName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const re = new RegExp(`<${escaped}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${escaped}>`, 'gi')
  const out: string[] = []
  for (const m of xml.matchAll(re)) {
    const val = decodeXmlEntities(m[1]).replace(/\s+/g, ' ').trim()
    if (val) out.push(val)
  }
  return out
}

async function fetchTextWithBudget(
  url: string,
  init: RequestInit,
  fetchImpl: typeof fetch,
  deadlineAt: number,
  maxBytes = MAX_BIB_RESPONSE_BYTES
): Promise<{ ok: boolean; status: number; text: string } | null> {
  const remainingMs = deadlineAt - Date.now()
  if (remainingMs <= 0) return null
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), remainingMs)
  if (typeof (timer as { unref?: () => void }).unref === 'function') {
    ;(timer as { unref: () => void }).unref()
  }
  try {
    const resp = await fetchImpl(url, { ...init, signal: controller.signal })
    const lenHdr = resp.headers?.get?.('content-length')
    if (lenHdr) {
      const len = Number.parseInt(lenHdr, 10)
      if (Number.isFinite(len) && len > maxBytes) {
        controller.abort()
        return null
      }
    }
    if (!resp.ok) {
      return { ok: false, status: resp.status, text: '' }
    }
    let text = ''
    if (resp.body && typeof resp.body.getReader === 'function') {
      const reader = resp.body.getReader()
      const decoder = new TextDecoder('utf-8')
      let total = 0
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        if (value) {
          total += value.byteLength
          if (total > maxBytes) {
            await reader.cancel().catch(() => {})
            controller.abort()
            return null
          }
          text += decoder.decode(value, { stream: true })
        }
      }
      text += decoder.decode()
    } else {
      text = await resp.text()
      if (Buffer.byteLength(text, 'utf8') > maxBytes) {
        return null
      }
    }
    return { ok: true, status: resp.status, text }
  } catch {
    return null
  } finally {
    clearTimeout(timer)
  }
}

function isValidBibtexString(text: string): boolean {
  return /^\s*@[A-Za-z]+\s*[{(]\s*[^,\s{}]+\s*,/.test(text)
}

export async function fetchDoiBibtex(
  doi: string,
  fetchImpl: typeof fetch = fetch,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  deadlineAt = Date.now() + timeoutMs
): Promise<string | null> {
  const cleanDoi = normalizeDoi(doi)
  if (!cleanDoi) return null
  const encodedPath = cleanDoi.split('/').map(encodeURIComponent).join('/')

  // Primary: doi.org content negotiation
  const primary = await fetchTextWithBudget(
    `https://doi.org/${encodedPath}`,
    {
      method: 'GET',
      headers: {
        Accept: 'application/x-bibtex; charset=utf-8',
        'User-Agent': USER_AGENT
      },
      redirect: 'follow'
    },
    fetchImpl,
    deadlineAt
  )
  if (primary?.ok) {
    const body = primary.text.trim()
    if (isValidBibtexString(body)) return body
  }

  // Fallback: Crossref direct BibTeX transform
  const fallback = await fetchTextWithBudget(
    `https://api.crossref.org/works/${encodeURIComponent(cleanDoi)}/transform/application/x-bibtex`,
    {
      method: 'GET',
      headers: { 'User-Agent': USER_AGENT }
    },
    fetchImpl,
    deadlineAt
  )
  if (fallback?.ok) {
    const body = fallback.text.trim()
    if (isValidBibtexString(body)) return body
  }

  return null
}

export async function fetchArxivBibtex(
  arxivId: string,
  fetchImpl: typeof fetch = fetch,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  deadlineAt = Date.now() + timeoutMs
): Promise<string | null> {
  const cleanId = arxivId.replace(/^arXiv:\s*/i, '').trim()
  if (!cleanId) return null

  const resp = await fetchTextWithBudget(
    `https://export.arxiv.org/api/query?id_list=${encodeURIComponent(cleanId)}`,
    {
      method: 'GET',
      headers: { Accept: 'application/atom+xml, application/xml, text/xml', 'User-Agent': USER_AGENT }
    },
    fetchImpl,
    deadlineAt
  )

  if (!resp || !resp.ok) return null
  const xml = resp.text
  const entryMatch = /<entry>([\s\S]*?)<\/entry>/i.exec(xml)
  if (!entryMatch) return null
  const entryXml = entryMatch[1]

  const title = xmlTag(entryXml, 'title')
  if (!title) return null
  const summary = xmlTag(entryXml, 'summary')
  const published = xmlTag(entryXml, 'published')
  const year = /^(\d{4})/.exec(published)?.[1] ?? ''
  const doi = xmlTag(entryXml, 'arxiv:doi')
  const journalRef = xmlTag(entryXml, 'arxiv:journal_ref')
  const primaryCat = /<arxiv:primary_category\b[^>]*\bterm="([^"]+)"/i.exec(entryXml)?.[1] ?? ''
  const authors = xmlAllTags(entryXml, 'author')
    .map((block) => xmlTag(block, 'name') || block)
    .filter(Boolean)

  // If arXiv entry has a published DOI, prefer Crossref / DOI BibTeX resolution
  if (doi) {
    const publishedBib = await fetchDoiBibtex(doi, fetchImpl, timeoutMs, deadlineAt)
    if (publishedBib) {
      const parsed = parseBibText(publishedBib)
      if (parsed[0] && !parsed[0].arxiv) {
        // Append eprint metadata cleanly before final closing brace
        return publishedBib.replace(/\}\s*$/, `,\n  eprint = {${cleanId}},\n  archivePrefix = {arXiv}\n}`)
      }
      return publishedBib
    }
  }

  const key = buildNormalizedBibKey({
    author: authors.join(' and '),
    year,
    title
  })

  const fields: Array<[string, string]> = [
    ['title', `{${escapeBibValue(title)}}`],
    ['author', escapeBibValue(authors.join(' and '))],
    ['year', year],
    ['journal', journalRef ? escapeBibValue(journalRef) : `arXiv preprint arXiv:${cleanId}`],
    ['eprint', cleanId],
    ['archivePrefix', 'arXiv']
  ]
  if (primaryCat) fields.push(['primaryClass', primaryCat])
  if (doi) fields.push(['doi', doi])
  fields.push(['url', `https://arxiv.org/abs/${cleanId}`])
  if (summary) fields.push(['abstract', escapeBibValue(summary)])

  const lines = fields
    .filter(([, val]) => Boolean(val))
    .map(([name, val]) => `  ${name} = {${val}}`)
  return `@article{${key},\n${lines.join(',\n')}\n}`
}

function unwrapOrField(val: unknown): unknown {
  if (val && typeof val === 'object' && 'value' in val) {
    return (val as { value: unknown }).value
  }
  return val
}

export async function fetchOpenReviewBibtex(
  noteId: string,
  fetchImpl: typeof fetch = fetch,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  deadlineAt = Date.now() + timeoutMs
): Promise<string | null> {
  if (!/^[A-Za-z0-9_-]{4,64}$/.test(noteId)) return null
  const resp = await fetchTextWithBudget(
    `https://api2.openreview.net/notes?id=${encodeURIComponent(noteId)}`,
    {
      method: 'GET',
      headers: { Accept: 'application/json', 'User-Agent': USER_AGENT }
    },
    fetchImpl,
    deadlineAt
  )
  if (!resp || !resp.ok) return null

  let json: { notes?: Array<Record<string, unknown>> } | null = null
  try {
    json = JSON.parse(resp.text) as { notes?: Array<Record<string, unknown>> }
  } catch {
    json = null
  }
  const note = json?.notes?.[0]
  if (!note || typeof note !== 'object') return null
  const content = (note.content && typeof note.content === 'object' ? note.content : {}) as Record<string, unknown>

  const rawBibtex = unwrapOrField(content._bibtex)
  if (typeof rawBibtex === 'string' && isValidBibtexString(rawBibtex)) {
    return rawBibtex.trim()
  }

  const rawDoi = unwrapOrField(content.doi ?? content.DOI)
  if (typeof rawDoi === 'string' && rawDoi.trim()) {
    const doiBib = await fetchDoiBibtex(rawDoi, fetchImpl, timeoutMs, deadlineAt)
    if (doiBib) return doiBib
  }

  const title = String(unwrapOrField(content.title) ?? '').trim()
  if (!title) return null
  const authorsRaw = unwrapOrField(content.authors)
  const authors = Array.isArray(authorsRaw) ? authorsRaw.map(String).filter(Boolean) : []
  const venue = String(unwrapOrField(content.venue) ?? unwrapOrField(content.venueid) ?? 'OpenReview').trim()
  const abstract = String(unwrapOrField(content.abstract) ?? '').trim()
  const ts = typeof note.pdate === 'number' ? note.pdate : typeof note.cdate === 'number' ? note.cdate : null
  const yearMatch = /\b(20\d{2}|19\d{2})\b/.exec(venue)
  const year = yearMatch ? yearMatch[1] : ts ? String(new Date(ts).getUTCFullYear()) : ''

  const key = buildNormalizedBibKey({ author: authors.join(' and '), year, title })
  const fields: Array<[string, string]> = [
    ['title', `{${escapeBibValue(title)}}`],
    ['author', escapeBibValue(authors.join(' and '))],
    ['booktitle', escapeBibValue(venue)],
    ['year', year],
    ['url', `https://openreview.net/forum?id=${noteId}`]
  ]
  if (abstract) fields.push(['abstract', escapeBibValue(abstract)])
  const lines = fields
    .filter(([, val]) => Boolean(val))
    .map(([name, val]) => `  ${name} = {${val}}`)
  return `@inproceedings{${key},\n${lines.join(',\n')}\n}`
}

export async function resolveBibIdentifier(
  identifier: string,
  {
    existingCitations = [],
    bibFiles = [],
    fetchImpl = fetch,
    timeoutMs = DEFAULT_TIMEOUT_MS
  }: {
    existingCitations?: ReadonlyArray<CitationEntry>
    bibFiles?: ReadonlyArray<string>
    fetchImpl?: typeof fetch
    timeoutMs?: number
  } = {}
): Promise<BibResolveResult> {
  const parsed = parseIdentifier(identifier)
  if (!parsed) {
    return { ok: false, message: 'Unrecognized DOI, arXiv ID, or OpenReview URL.' }
  }

  let rawBibtex: string | null = null
  if (parsed.kind === 'doi') {
    rawBibtex = await fetchDoiBibtex(parsed.doi, fetchImpl, timeoutMs)
  } else if (parsed.kind === 'arxiv') {
    rawBibtex = await fetchArxivBibtex(parsed.arxivId, fetchImpl, timeoutMs)
  } else {
    rawBibtex = await fetchOpenReviewBibtex(parsed.noteId, fetchImpl, timeoutMs)
  }

  if (!rawBibtex) {
    return {
      ok: false,
      message: `Could not fetch BibTeX metadata for ${identifier.trim()}.`
    }
  }

  const parsedEntries = parseBibText(rawBibtex)
  const entry: Partial<CitationEntry> = parsedEntries[0] ?? {}
  if (parsed.kind === 'doi' && !entry.doi) entry.doi = parsed.doi
  if (parsed.kind === 'arxiv' && !entry.arxiv) entry.arxiv = parsed.arxivId

  const bibFile = bibFiles[0] || 'references.bib'
  const duplicate = findDuplicateCitation(entry, existingCitations)
  if (duplicate) {
    return {
      ok: true,
      key: duplicate.key,
      duplicateOf: duplicate.key,
      summary: formatCitationSummary(duplicate),
      bibFile
    }
  }

  const existingKeys = new Set(existingCitations.map((c) => c.key))
  const normalizedKey = buildNormalizedBibKey(entry, existingKeys)
  const bibtex = rewriteBibKey(rawBibtex, normalizedKey).trim()
  const summary = formatCitationSummary({ ...entry, key: normalizedKey })

  return {
    ok: true,
    bibtex,
    key: normalizedKey,
    summary,
    bibFile
  }
}

export async function resolveAndAddBib({
  identifier,
  existingCitations = [],
  bibFiles = [],
  readBibFile,
  writeBibFile,
  fetchImpl = fetch,
  timeoutMs = DEFAULT_TIMEOUT_MS
}: {
  identifier: string
  existingCitations?: ReadonlyArray<CitationEntry>
  bibFiles?: ReadonlyArray<string>
  readBibFile?: (rel: string) => Promise<{ text: string; sha256: string | null } | null>
  writeBibFile?: (rel: string, text: string, baseSha256: string | null) => Promise<{ ok: boolean }>
  fetchImpl?: typeof fetch
  timeoutMs?: number
}): Promise<BibResolveResult & { added?: boolean }> {
  const res = await resolveBibIdentifier(identifier, {
    existingCitations,
    bibFiles,
    fetchImpl,
    timeoutMs
  })
  if (!res.ok || res.duplicateOf || !res.bibtex || !res.bibFile || !writeBibFile) {
    return { ...res, added: false }
  }
  let existing: { text: string; sha256: string | null } | null = null
  if (readBibFile) {
    try {
      existing = await readBibFile(res.bibFile)
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code
      if (code !== 'ENOENT') {
        return {
          ok: false,
          added: false,
          bibFile: res.bibFile,
          message: `Failed to read ${res.bibFile}: ${err instanceof Error ? err.message : String(err)}`
        }
      }
      existing = null
    }
  }
  const prefix = existing?.text ? (existing.text.endsWith('\n') ? `${existing.text}\n` : `${existing.text}\n\n`) : ''
  const nextText = `${prefix}${res.bibtex}\n`
  const written = await writeBibFile(res.bibFile, nextText, existing?.sha256 ?? null)
  return { ...res, added: Boolean(written.ok) }
}

function mapCrossrefTypeToBibtex(rawType: unknown): string {
  switch (String(rawType ?? '').toLowerCase()) {
    case 'proceedings-article':
      return 'inproceedings'
    case 'book':
    case 'monograph':
      return 'book'
    case 'book-chapter':
      return 'incollection'
    case 'dissertation':
      return 'phdthesis'
    case 'report':
      return 'techreport'
    case 'posted-content':
      return 'misc'
    default:
      return 'article'
  }
}

function extractCrossrefYear(item: Record<string, unknown>): string {
  for (const field of ['published', 'published-print', 'published-online', 'issued', 'created']) {
    const obj = item[field]
    if (obj && typeof obj === 'object' && 'date-parts' in obj) {
      const parts = (obj as { 'date-parts'?: unknown })['date-parts']
      if (Array.isArray(parts) && Array.isArray(parts[0]) && typeof parts[0][0] === 'number') {
        const y = String(parts[0][0])
        if (/^\d{4}$/.test(y)) return y
      }
    }
  }
  return ''
}

function formatCrossrefAuthors(rawAuthors: unknown): string {
  if (!Array.isArray(rawAuthors)) return ''
  const names: string[] = []
  for (const a of rawAuthors) {
    if (!a || typeof a !== 'object') continue
    const rec = a as Record<string, unknown>
    const family = typeof rec.family === 'string' ? rec.family.trim() : ''
    const given = typeof rec.given === 'string' ? rec.given.trim() : ''
    const name = typeof rec.name === 'string' ? rec.name.trim() : ''
    if (given && family) names.push(`${given} ${family}`)
    else if (family || given || name) names.push(family || given || name)
  }
  return names.join(' and ')
}

export async function searchCrossrefBibliography(
  query: string,
  {
    existingCitations = [],
    fetchImpl = fetch,
    timeoutMs = DEFAULT_TIMEOUT_MS
  }: {
    existingCitations?: ReadonlyArray<CitationEntry>
    fetchImpl?: typeof fetch
    timeoutMs?: number
  } = {}
): Promise<BibSearchResult> {
  const cleanQuery = typeof query === 'string' ? query.trim().slice(0, 512) : ''
  if (!cleanQuery) {
    return { ok: false, results: [], message: 'Search query is required.' }
  }

  const deadlineAt = Date.now() + timeoutMs
  const url = `https://api.crossref.org/works?query.bibliographic=${encodeURIComponent(cleanQuery)}&rows=5`
  const resp = await fetchTextWithBudget(
    url,
    {
      method: 'GET',
      headers: { Accept: 'application/json', 'User-Agent': USER_AGENT }
    },
    fetchImpl,
    deadlineAt
  )
  if (!resp || !resp.ok) {
    return {
      ok: false,
      results: [],
      message: resp ? `Crossref search failed (HTTP ${resp.status}).` : 'Crossref search failed or timed out.'
    }
  }

  let parsed: { message?: { items?: Array<Record<string, unknown>> } } | null = null
  try {
    parsed = JSON.parse(resp.text) as { message?: { items?: Array<Record<string, unknown>> } }
  } catch {
    parsed = null
  }
  const items = Array.isArray(parsed?.message?.items) ? parsed.message.items : null
  if (!items) {
    return { ok: false, results: [], message: 'Unexpected response format from Crossref.' }
  }

  const usedKeys = new Set(existingCitations.map((c) => c.key))
  const results: CrossrefSearchItem[] = []
  for (const item of items.slice(0, 5)) {
    if (!item || typeof item !== 'object') continue
    const titleRaw = Array.isArray(item.title) ? String(item.title[0] ?? '') : typeof item.title === 'string' ? item.title : ''
    const title = escapeBibValue(titleRaw)
    if (!title) continue
    const authors = escapeBibValue(formatCrossrefAuthors(item.author))
    const year = extractCrossrefYear(item)
    const venueRaw = Array.isArray(item['container-title'])
      ? String(item['container-title'][0] ?? '')
      : Array.isArray(item['short-container-title'])
        ? String(item['short-container-title'][0] ?? '')
        : typeof item.publisher === 'string'
          ? item.publisher
          : ''
    const venue = escapeBibValue(venueRaw)
    const rawDoi = typeof item.DOI === 'string' ? normalizeDoi(item.DOI).replace(/[\x00-\x1f\x7f{}]/g, '') : ''
    const doi = rawDoi ? escapeBibValue(rawDoi) || undefined : undefined

    const key = buildNormalizedBibKey({ author: authors, year, title }, usedKeys)
    usedKeys.add(key)

    const bibType = mapCrossrefTypeToBibtex(item.type)
    const fields: Array<[string, string]> = [
      ['title', `{${title}}`],
      ['author', authors],
      [bibType === 'inproceedings' ? 'booktitle' : 'journal', venue],
      ['year', year]
    ]
    if (typeof item.volume === 'string' && item.volume.trim()) fields.push(['volume', escapeBibValue(item.volume)])
    if (typeof item.issue === 'string' && item.issue.trim()) fields.push(['number', escapeBibValue(item.issue)])
    if (typeof item.page === 'string' && item.page.trim()) fields.push(['pages', escapeBibValue(item.page)])
    if (doi) {
      fields.push(['doi', escapeBibValue(doi)])
      fields.push(['url', escapeBibValue(`https://doi.org/${doi}`)])
    }
    const bibLines = fields
      .filter(([, val]) => Boolean(val))
      .map(([name, val]) => `  ${name} = {${val}}`)
    const bibtex = `@${bibType}{${key},\n${bibLines.join(',\n')}\n}`

    results.push({
      ...(doi ? { doi } : {}),
      title,
      authors,
      ...(year ? { year } : {}),
      ...(venue ? { venue } : {}),
      bibtex,
      key
    })
  }

  return { ok: true, results }
}

export type BibResolvedTarget = ZoteroResolvedTarget

export interface BibHandlerDeps extends ZoteroBibDeps {
  resolveTarget(loc: Loc): Promise<BibResolvedTarget | null>
  readBibFile?: (target: BibResolvedTarget, rel: string) => Promise<{ text: string; sha256: string } | null>
  writeBibFile?: (
    target: BibResolvedTarget,
    rel: string,
    text: string,
    baseSha256: string | null
  ) => Promise<{ ok: boolean; sha256: string; conflict?: boolean }>
  onBibMutated?: (ev: {
    hostKey: string
    workspaceId: string | null
    projectDir: string
    rel: string
    text: string
    sha256: string
    keys: string[]
  }) => Promise<void>
  fetchImpl?: typeof fetch
  zoteroEndpoint?: string
}

export function registerBibHandlers(orca: OrcaWorkerApi, deps: BibHandlerDeps): { dispose(): void } {
  const zoteroDeps: ZoteroBibDeps = {
    ...deps,
    findDuplicateCitation
  }

  const subs = [
    orca.panels.handle('bib.resolve', async (input) => {
      const identifier = typeof input?.identifier === 'string' ? input.identifier.trim() : ''
      if (!identifier) {
        return { ok: false, message: 'Identifier is required.' }
      }
      const target = await deps.resolveTarget({
        sessionId: input?.sessionId,
        projectDir: input?.projectDir,
        workspaceId: input?.workspaceId,
        hostId: input?.hostId,
        hostKey: input?.hostKey
      })
      let existingCitations: CitationEntry[] = target?.scan?.citations ?? []
      let bibFiles: string[] = target?.scan?.files.bib ?? []
      if (target && !target.scan && target.readBibFallback) {
        const fb = await target.readBibFallback().catch(() => ({ citations: [], bibFiles: [] }))
        existingCitations = fb.citations
        bibFiles = fb.bibFiles
      }
      return resolveBibIdentifier(identifier, {
        existingCitations,
        bibFiles,
        fetchImpl: deps.fetchImpl
      })
    }),
    orca.panels.handle('bib.search', async (input) => {
      const query = typeof input?.query === 'string' ? input.query.trim() : ''
      if (!query) {
        return { ok: false, results: [], message: 'Search query is required.' }
      }
      const target = await deps
        .resolveTarget({
          sessionId: input?.sessionId,
          projectDir: input?.projectDir,
          workspaceId: input?.workspaceId,
          hostId: input?.hostId,
          hostKey: input?.hostKey
        })
        .catch(() => null)
      let existingCitations: CitationEntry[] = target?.scan?.citations ?? []
      if (target && !target.scan && target.readBibFallback) {
        const fb = await target.readBibFallback().catch(() => ({ citations: [], bibFiles: [] }))
        existingCitations = fb.citations
      }
      return searchCrossrefBibliography(query, {
        existingCitations,
        fetchImpl: deps.fetchImpl
      })
    }),
    orca.panels.handle('bib.zoteroStatus', async () => {
      return probeZoteroStatus(deps.zoteroEndpoint, deps.fetchImpl)
    }),
    orca.panels.handle('bib.zoteroPick', async (input) => {
      return zoteroPick(input ?? {}, zoteroDeps)
    }),
    orca.panels.handle('bib.zoteroSyncCollection', async (input) => {
      return zoteroSyncCollection(input ?? {}, zoteroDeps)
    })
  ]

  return {
    dispose() {
      for (const s of subs) {
        try {
          s.dispose()
        } catch {
          // ignore
        }
      }
    }
  }
}
