// SPDX-License-Identifier: MIT
// Optional local Zotero / Better BibTeX client (127.0.0.1:23119) for Lumen TeX.
import { createHash } from 'node:crypto'
import type { CitationEntry, Loc, ProjectData } from '../../src/protocol'
import { parseBibText } from '../tex/project'

export const DEFAULT_ZOTERO_ENDPOINT = 'http://127.0.0.1:23119'
const PROBE_TIMEOUT_MS = 500
const SYNC_TIMEOUT_MS = 10_000
const PICK_TIMEOUT_MS = 60_000
const MAX_ZOTERO_BYTES = 4 * 1024 * 1024

export interface ZoteroResolvedTarget {
  projectDir: string
  rootDir: string
  hostKey?: string
  workspaceId?: string | null
  scan?: ProjectData | null
  readBibFallback?: () => Promise<{ citations: CitationEntry[]; bibFiles: string[] }>
  [key: string]: unknown
}

export interface ZoteroBibDeps {
  resolveTarget(loc: Loc): Promise<ZoteroResolvedTarget | null>
  readBibFile?: (target: ZoteroResolvedTarget, rel: string) => Promise<{ text: string; sha256: string } | null>
  writeBibFile?: (
    target: ZoteroResolvedTarget,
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
    prevText?: string
  }) => Promise<void>
  fetchImpl?: typeof fetch
  zoteroEndpoint?: string
  findDuplicateCitation?: (candidate: Partial<CitationEntry>, existing: ReadonlyArray<CitationEntry>) => CitationEntry | null
}

function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

async function fetchBoundedText(
  url: string,
  init: RequestInit,
  fetchImpl: typeof fetch,
  timeoutMs: number,
  maxBytes = MAX_ZOTERO_BYTES
): Promise<{ ok: boolean; status: number; text: string; tooLarge?: boolean; redirected?: boolean } | null> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  if (typeof (timer as { unref?: () => void }).unref === 'function') {
    ;(timer as { unref: () => void }).unref()
  }
  try {
    const resp = await fetchImpl(url, { ...init, redirect: 'error', signal: controller.signal })
    if (resp.redirected || (resp.status >= 300 && resp.status < 400)) {
      try {
        await resp.body?.cancel?.()
      } catch {
        // ignore
      }
      return { ok: false, status: resp.status, text: '', redirected: true }
    }
    const lenHdr = resp.headers?.get?.('content-length')
    if (lenHdr) {
      const len = Number.parseInt(lenHdr, 10)
      if (Number.isFinite(len) && len > maxBytes) {
        try {
          await resp.body?.cancel?.()
        } catch {
          // ignore
        }
        controller.abort()
        return { ok: false, status: resp.status, text: '', tooLarge: true }
      }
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
            return { ok: false, status: resp.status, text: '', tooLarge: true }
          }
          text += decoder.decode(value, { stream: true })
        }
      }
      text += decoder.decode()
    } else {
      text = await resp.text()
      if (Buffer.byteLength(text, 'utf8') > maxBytes) {
        return { ok: false, status: resp.status, text: '', tooLarge: true }
      }
    }
    return { ok: resp.ok, status: resp.status, text }
  } catch (err) {
    const msg =
      err instanceof Error ? `${err.message} ${err.cause instanceof Error ? err.cause.message : ''}` : String(err)
    if (/redirect/i.test(msg)) {
      return { ok: false, status: 0, text: '', redirected: true }
    }
    return null
  } finally {
    clearTimeout(timer)
  }
}

function hasUrlCredentials(u: URL, rawStr?: string): boolean {
  if (u.username || u.password) return true
  if (rawStr && /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^/?#]*@/.test(rawStr)) return true
  return false
}

function isValidLoopbackPort(portStr: string): boolean {
  if (!/^\d+$/.test(portStr)) return false
  const portNum = Number(portStr)
  return Number.isInteger(portNum) && portNum >= 1024 && portNum <= 65535
}

function isValidLoopbackEndpointUrl(u: URL, rawStr?: string): boolean {
  if (u.protocol !== 'http:') return false
  if (u.hostname !== '127.0.0.1' && u.hostname !== '[::1]') return false
  if (hasUrlCredentials(u, rawStr)) return false
  if (!isValidLoopbackPort(u.port)) return false
  return true
}

export function normalizeZoteroEndpoint(raw?: string): string {
  const trimmed = (raw ?? DEFAULT_ZOTERO_ENDPOINT).trim().replace(/\/+$/, '')
  try {
    const u = new URL(trimmed)
    if (isValidLoopbackEndpointUrl(u, trimmed)) {
      return `${u.protocol}//${u.host}`
    }
  } catch {
    // fallback
  }
  return DEFAULT_ZOTERO_ENDPOINT
}

export function resolveLocalZoteroUrl(endpoint: string, rawUrl?: string): string | null {
  let ep: URL
  try {
    ep = new URL(endpoint)
  } catch {
    return null
  }
  if (!isValidLoopbackEndpointUrl(ep, endpoint.trim())) {
    return null
  }
  if (!rawUrl || !rawUrl.trim()) {
    return `${ep.origin}/better-bibtex/export/library?/1/library.bib`
  }
  const trimmed = rawUrl.trim()
  if (trimmed.startsWith('/')) {
    if (trimmed.startsWith('//') || trimmed.startsWith('/\\')) {
      return null
    }
    try {
      const u = new URL(trimmed, ep.origin)
      if (u.protocol === 'http:' && u.origin === ep.origin && !hasUrlCredentials(u)) {
        return u.toString()
      }
    } catch {
      return null
    }
    return null
  }
  try {
    const u = new URL(trimmed)
    if (u.protocol === 'http:' && u.origin === ep.origin && !hasUrlCredentials(u, trimmed)) {
      return u.toString()
    }
  } catch {
    return null
  }
  return null
}

export async function probeZoteroStatus(
  endpointRaw?: string,
  fetchImpl: typeof fetch = fetch
): Promise<{ running: boolean; betterBibTex: boolean; endpoint: string }> {
  const endpoint = normalizeZoteroEndpoint(endpointRaw)
  const started = Date.now()

  const bbt = await fetchBoundedText(
    `${endpoint}/better-bibtex/cayw?probe=true`,
    { method: 'GET' },
    fetchImpl,
    PROBE_TIMEOUT_MS,
    64 * 1024
  )
  if (bbt?.ok) {
    return { running: true, betterBibTex: true, endpoint }
  }

  const remaining = PROBE_TIMEOUT_MS - (Date.now() - started)
  if (remaining <= 20) {
    return { running: false, betterBibTex: false, endpoint }
  }
  const ping = await fetchBoundedText(
    `${endpoint}/connector/ping`,
    { method: 'GET' },
    fetchImpl,
    remaining,
    64 * 1024
  )
  if (ping?.ok) {
    return { running: true, betterBibTex: false, endpoint }
  }

  return { running: false, betterBibTex: false, endpoint }
}

export function splitBibtexEntries(rawBibtex: string): Array<{ key: string; raw: string; parsed: CitationEntry | null }> {
  const entries: Array<{ key: string; raw: string; parsed: CitationEntry | null }> = []
  const text = rawBibtex.replace(/\r\n/g, '\n')
  let i = 0

  while (i < text.length) {
    const atIdx = text.indexOf('@', i)
    if (atIdx === -1) break
    const headMatch = /^@([A-Za-z]+)\s*([{(])/.exec(text.slice(atIdx))
    if (!headMatch) {
      i = atIdx + 1
      continue
    }
    const entryType = headMatch[1].toLowerCase()
    const openChar = headMatch[2]
    const closeChar = openChar === '{' ? '}' : ')'
    const openPos = atIdx + headMatch[0].length - 1

    let depth = 0
    let inQuotes = false
    let endPos = -1
    for (let j = openPos; j < text.length; j += 1) {
      const ch = text[j]
      if (ch === '\\') {
        j += 1
        continue
      }
      if (ch === '"' && depth === 1) {
        inQuotes = !inQuotes
        continue
      }
      if (!inQuotes) {
        if (ch === openChar) depth += 1
        else if (ch === closeChar) {
          depth -= 1
          if (depth === 0) {
            endPos = j + 1
            break
          }
        }
      }
    }

    if (endPos === -1) break
    const rawBlock = text.slice(atIdx, endPos).trim()
    i = endPos

    if (entryType === 'comment' || entryType === 'preamble' || entryType === 'string') {
      continue
    }
    const parsed = parseBibText(rawBlock)[0] ?? null
    const keyMatch = /^@[A-Za-z]+\s*[{(]\s*([^,\s{}]+)/.exec(rawBlock)
    const key = parsed?.key || keyMatch?.[1]?.trim() || ''
    if (!key) continue
    entries.push({ key, raw: rawBlock, parsed })
  }

  return entries
}

async function mergeBibEntriesIntoTarget({
  rawBibtex,
  loc,
  deps
}: {
  rawBibtex: string
  loc: Loc
  deps: ZoteroBibDeps
}): Promise<{
  ok: boolean
  keys: string[]
  addedKeys: string[]
  duplicateKeys: string[]
  bibFile?: string
  bibText?: string
  bibSha256?: string
  message?: string
}> {
  const split = splitBibtexEntries(rawBibtex)
  if (split.length === 0) {
    return { ok: false, keys: [], addedKeys: [], duplicateKeys: [], message: 'No valid BibTeX entries returned.' }
  }

  const target = await deps.resolveTarget(loc)
  let existingCitations: CitationEntry[] = target?.scan?.citations ? [...target.scan.citations] : []
  let bibFiles: string[] = target?.scan?.files.bib ? [...target.scan.files.bib] : []
  if (target && !target.scan && target.readBibFallback) {
    const fb = await target.readBibFallback().catch(() => ({ citations: [], bibFiles: [] }))
    existingCitations = [...fb.citations]
    bibFiles = [...fb.bibFiles]
  }

  const bibFile = bibFiles[0] || 'references.bib'
  let existingFile: { text: string; sha256: string } | null = null

  if (target && deps.readBibFile) {
    try {
      existingFile = await deps.readBibFile(target, bibFile)
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code
      if (code !== 'ENOENT') {
        return {
          ok: false,
          keys: [],
          addedKeys: [],
          duplicateKeys: [],
          bibFile,
          message: `Failed to read ${bibFile}: ${err instanceof Error ? err.message : String(err)}`
        }
      }
      existingFile = null
    }
  }

  if (existingFile?.text) {
    const fileCitations = parseBibText(existingFile.text, bibFile)
    const seen = new Set(existingCitations.map((c) => c.key))
    for (const c of fileCitations) {
      if (!seen.has(c.key)) {
        seen.add(c.key)
        existingCitations.push(c)
      }
    }
  }

  const existingKeys = new Set(existingCitations.map((c) => c.key))
  const keys: string[] = []
  const addedKeys: string[] = []
  const duplicateKeys: string[] = []
  const duplicateKeySet = new Set<string>()
  const blocksToAppend: string[] = []

  for (const item of split) {
    if (existingKeys.has(item.key)) {
      keys.push(item.key)
      if (!duplicateKeySet.has(item.key)) {
        duplicateKeySet.add(item.key)
        duplicateKeys.push(item.key)
      }
      continue
    }
    const dup =
      item.parsed && deps.findDuplicateCitation ? deps.findDuplicateCitation(item.parsed, existingCitations) : null
    if (dup) {
      keys.push(dup.key)
      if (!duplicateKeySet.has(dup.key)) {
        duplicateKeySet.add(dup.key)
        duplicateKeys.push(dup.key)
      }
      continue
    }
    existingKeys.add(item.key)
    if (item.parsed) existingCitations.push(item.parsed)
    keys.push(item.key)
    addedKeys.push(item.key)
    blocksToAppend.push(item.raw)
  }

  let bibText = existingFile?.text
  let bibSha256 = existingFile?.sha256

  if (blocksToAppend.length > 0 && target && deps.writeBibFile) {
    const prefix = existingFile?.text
      ? existingFile.text.endsWith('\n')
        ? `${existingFile.text}\n`
        : `${existingFile.text}\n\n`
      : ''
    const nextText = `${prefix}${blocksToAppend.join('\n\n')}\n`
    const written = await deps.writeBibFile(target, bibFile, nextText, existingFile?.sha256 ?? null)
    if (!written.ok) {
      return {
        ok: false,
        keys,
        addedKeys: [],
        duplicateKeys,
        bibFile,
        message: written.conflict
          ? 'Bibliography file changed on disk; please retry.'
          : `Failed to write ${bibFile}.`
      }
    }
    bibText = nextText
    bibSha256 = written.sha256 || sha256Hex(nextText)
    if (deps.onBibMutated) {
      await deps.onBibMutated({
        hostKey: target.hostKey ?? 'local',
        workspaceId: target.workspaceId ?? null,
        projectDir: target.projectDir,
        rel: bibFile,
        text: nextText,
        sha256: bibSha256,
        keys,
        prevText: existingFile?.text
      })
    }
  }

  return {
    ok: true,
    keys,
    addedKeys,
    duplicateKeys,
    bibFile,
    ...(bibText !== undefined ? { bibText } : {}),
    ...(bibSha256 !== undefined ? { bibSha256 } : {})
  }
}

export async function zoteroPick(
  input: Loc & { query?: string },
  deps: ZoteroBibDeps
): Promise<{
  ok: boolean
  canceled?: boolean
  bibtex?: string
  keys?: string[]
  addedKeys?: string[]
  duplicateKeys?: string[]
  bibFile?: string
  bibText?: string
  bibSha256?: string
  message?: string
}> {
  const fetchImpl = deps.fetchImpl ?? fetch
  const endpoint = normalizeZoteroEndpoint(deps.zoteroEndpoint)
  const query = typeof input?.query === 'string' ? input.query.trim() : ''
  let rawBibtex = ''

  if (query) {
    const searchRes = await fetchBoundedText(
      `${endpoint}/better-bibtex/json-rpc`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', method: 'item.search', params: [query] })
      },
      fetchImpl,
      SYNC_TIMEOUT_MS
    )
    if (searchRes?.tooLarge) {
      return { ok: false, message: 'Zotero response exceeded 4 MB limit.' }
    }
    if (searchRes?.redirected) {
      return { ok: false, message: 'Zotero request was redirected and rejected.' }
    }
    if (!searchRes || !searchRes.ok) {
      return {
        ok: false,
        message: 'Zotero / Better BibTeX is not running locally on 127.0.0.1:23119.'
      }
    }
    let citekeys: string[] = []
    try {
      const parsed = JSON.parse(searchRes.text) as { result?: Array<{ citekey?: string; citationKey?: string }> }
      const items = Array.isArray(parsed?.result) ? parsed.result : []
      citekeys = items
        .map((it) => it?.citationKey || it?.citekey || '')
        .filter((k): k is string => Boolean(k))
        .slice(0, 10)
    } catch {
      citekeys = []
    }
    if (citekeys.length === 0) {
      return { ok: true, canceled: true, keys: [], addedKeys: [], duplicateKeys: [] }
    }
    const expRes = await fetchBoundedText(
      `${endpoint}/better-bibtex/json-rpc`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', method: 'item.export', params: [citekeys, 'betterbibtex'] })
      },
      fetchImpl,
      SYNC_TIMEOUT_MS
    )
    if (expRes?.tooLarge) {
      return { ok: false, message: 'Zotero response exceeded 4 MB limit.' }
    }
    if (expRes?.redirected) {
      return { ok: false, message: 'Zotero request was redirected and rejected.' }
    }
    if (!expRes || !expRes.ok) {
      return { ok: false, message: 'Better BibTeX failed to export selected items.' }
    }
    try {
      const parsed = JSON.parse(expRes.text) as { result?: unknown }
      if (typeof parsed?.result === 'string') {
        rawBibtex = parsed.result
      } else if (Array.isArray(parsed?.result) && typeof parsed.result[2] === 'string') {
        rawBibtex = parsed.result[2]
      }
    } catch {
      rawBibtex = expRes.text
    }
  } else {
    const caywRes = await fetchBoundedText(
      `${endpoint}/better-bibtex/cayw?format=bibtex`,
      { method: 'GET' },
      fetchImpl,
      PICK_TIMEOUT_MS
    )
    if (!caywRes) {
      return {
        ok: false,
        message: 'Zotero / Better BibTeX is not running locally on 127.0.0.1:23119.'
      }
    }
    if (caywRes.tooLarge) {
      return { ok: false, message: 'Zotero response exceeded 4 MB limit.' }
    }
    if (caywRes.redirected) {
      return { ok: false, message: 'Zotero request was redirected and rejected.' }
    }
    if (!caywRes.ok) {
      return {
        ok: false,
        message: `Better BibTeX CAYW picker returned HTTP ${caywRes.status}.`
      }
    }
    rawBibtex = caywRes.text
  }

  if (!rawBibtex.trim()) {
    return { ok: true, canceled: true }
  }

  const merged = await mergeBibEntriesIntoTarget({
    rawBibtex,
    loc: {
      sessionId: input?.sessionId,
      projectDir: input?.projectDir,
      workspaceId: input?.workspaceId,
      hostId: input?.hostId,
      hostKey: input?.hostKey
    },
    deps
  })
  if (!merged.ok) {
    return { ok: false, message: merged.message }
  }

  return {
    ok: true,
    bibtex: rawBibtex.trim(),
    keys: merged.keys,
    addedKeys: merged.addedKeys,
    duplicateKeys: merged.duplicateKeys,
    bibFile: merged.bibFile,
    ...(merged.bibText !== undefined ? { bibText: merged.bibText } : {}),
    ...(merged.bibSha256 !== undefined ? { bibSha256: merged.bibSha256 } : {})
  }
}

export async function zoteroSyncCollection(
  input: Loc & { collectionUrl?: string },
  deps: ZoteroBibDeps
): Promise<{
  ok: boolean
  added: number
  updated: number
  bibFile?: string
  bibText?: string
  bibSha256?: string
  message?: string
}> {
  const fetchImpl = deps.fetchImpl ?? fetch
  const endpoint = normalizeZoteroEndpoint(deps.zoteroEndpoint)
  const targetUrl = resolveLocalZoteroUrl(endpoint, input?.collectionUrl)
  if (!targetUrl) {
    return {
      ok: false,
      added: 0,
      updated: 0,
      message: 'Only local numeric Zotero URLs (http://127.0.0.1:<port> or http://[::1]:<port>) are allowed.'
    }
  }

  const res = await fetchBoundedText(targetUrl, { method: 'GET' }, fetchImpl, SYNC_TIMEOUT_MS)
  if (!res || !res.ok) {
    return {
      ok: false,
      added: 0,
      updated: 0,
      message: res?.tooLarge
        ? 'Zotero response exceeded 4 MB limit.'
        : res?.redirected
          ? 'Zotero collection export was redirected and rejected.'
          : res
            ? `Zotero collection export failed (HTTP ${res.status}).`
            : 'Zotero / Better BibTeX is not running locally on 127.0.0.1:23119.'
    }
  }

  if (!res.text.trim()) {
    return { ok: true, added: 0, updated: 0, message: 'Zotero collection is empty.' }
  }

  const merged = await mergeBibEntriesIntoTarget({
    rawBibtex: res.text,
    loc: {
      sessionId: input?.sessionId,
      projectDir: input?.projectDir,
      workspaceId: input?.workspaceId,
      hostId: input?.hostId,
      hostKey: input?.hostKey
    },
    deps
  })
  if (!merged.ok) {
    return { ok: false, added: 0, updated: 0, bibFile: merged.bibFile, message: merged.message }
  }

  return {
    ok: true,
    added: merged.addedKeys.length,
    updated: 0,
    bibFile: merged.bibFile,
    ...(merged.bibText !== undefined ? { bibText: merged.bibText } : {}),
    ...(merged.bibSha256 !== undefined ? { bibSha256: merged.bibSha256 } : {})
  }
}
