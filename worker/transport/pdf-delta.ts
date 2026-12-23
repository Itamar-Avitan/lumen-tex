// SPDX-License-Identifier: MIT
// PDF-aware Content-Defined Chunking (CDC) delta transport for fast remote SSH PDF sync,
// plus zero-line-shift graphicx draft injection for Fast Draft Mode.
import { createHash } from 'node:crypto'
import { deflateSync, inflateSync } from 'node:zlib'

const MIN_CHUNK_BYTES = 4 * 1024
const MAX_CHUNK_BYTES = 64 * 1024
export const MAX_PDF_INFLATE_BYTES = 64 * 1024 * 1024
export const MAX_KNOWN_CHUNK_IDS = 4096

const ENDOBJ_LF = Buffer.from('endobj\n', 'ascii')
const ENDOBJ_CRLF = Buffer.from('endobj\r\n', 'ascii')

export interface PdfChunk {
  id: string
  bytes: Buffer
}

export interface PdfChunkIndex {
  sha256: string
  bytes: Buffer
  chunks: Map<string, Buffer>
  chunkIds: string[]
}

export interface PdfDeltaPayload {
  recipe: Array<string | [number, number]>
  missZlibB64: string
}

function chunkId(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex').slice(0, 12)
}

/**
 * Splits a PDF buffer into shift-invariant object-aligned chunks (`endobj` boundaries) so
 * embedded figures & fonts of ANY size (4 KB to multi-MB) retain identical chunk IDs even when
 * earlier text edits shift every downstream PDF byte offset.
 */
export function chunkPdfBytes(buf: Buffer): PdfChunk[] {
  const chunks: PdfChunk[] = []
  const n = buf.length
  let pos = 0
  let pendingStart = -1
  let pendingEnd = -1

  const flushPending = () => {
    if (pendingStart >= 0 && pendingEnd > pendingStart) {
      const slice = buf.subarray(pendingStart, pendingEnd)
      chunks.push({ id: chunkId(slice), bytes: slice })
    }
    pendingStart = -1
    pendingEnd = -1
  }

  while (pos < n) {
    const lfIdx = buf.indexOf(ENDOBJ_LF, pos)
    const crlfIdx = buf.indexOf(ENDOBJ_CRLF, pos)
    let segEnd = n
    if (lfIdx >= 0) segEnd = lfIdx + ENDOBJ_LF.length
    if (crlfIdx >= 0) {
      const cand = crlfIdx + ENDOBJ_CRLF.length
      if (cand < segEnd) segEnd = cand
    }
    const segLen = segEnd - pos

    if (segLen >= MIN_CHUNK_BYTES) {
      flushPending()
      let off = pos
      while (off < segEnd) {
        const nextOff = Math.min(segEnd, off + MAX_CHUNK_BYTES)
        const slice = buf.subarray(off, nextOff)
        chunks.push({ id: chunkId(slice), bytes: slice })
        off = nextOff
      }
    } else {
      if (pendingStart < 0) pendingStart = pos
      pendingEnd = segEnd
      if (pendingEnd - pendingStart >= MIN_CHUNK_BYTES) {
        flushPending()
      }
    }
    pos = segEnd
  }

  flushPending()
  return chunks
}

export function buildPdfChunkIndex(bytes: Buffer, sha256?: string): PdfChunkIndex {
  const resolvedSha = sha256 ?? createHash('sha256').update(bytes).digest('hex')
  const chunks = new Map<string, Buffer>()
  const chunkIds: string[] = []
  for (const chunk of chunkPdfBytes(bytes)) {
    if (!chunks.has(chunk.id)) {
      chunks.set(chunk.id, chunk.bytes)
      if (chunkIds.length < MAX_KNOWN_CHUNK_IDS) chunkIds.push(chunk.id)
    }
  }
  return { sha256: resolvedSha, bytes, chunks, chunkIds }
}

export function encodePdfDelta(newBytes: Buffer, knownIds: ReadonlySet<string>): PdfDeltaPayload | null {
  if (newBytes.length < 16 * 1024 || knownIds.size === 0) return null
  const chunks = chunkPdfBytes(newBytes)
  const recipe: Array<string | [number, number]> = []
  const misses: Buffer[] = []
  let missOffset = 0
  let hitCount = 0

  for (const chunk of chunks) {
    if (knownIds.has(chunk.id)) {
      recipe.push(chunk.id)
      hitCount += 1
    } else {
      misses.push(chunk.bytes)
      recipe.push([missOffset, chunk.bytes.length])
      missOffset += chunk.bytes.length
    }
  }
  if (hitCount === 0) return null
  const missBuf = misses.length > 0 ? Buffer.concat(misses, missOffset) : Buffer.alloc(0)
  const missZlib = deflateSync(missBuf, { level: 6 })
  if (missZlib.length + recipe.length * 16 >= newBytes.length * 0.85) return null
  return {
    recipe,
    missZlibB64: missZlib.toString('base64')
  }
}

/**
 * Reconstructs a PDF buffer from a delta recipe + known chunks and verifies its full SHA-256.
 * Returns null on any missing chunk, bounds violation, inflate failure, or SHA-256 mismatch.
 */
export function reconstructPdfDelta(
  delta: PdfDeltaPayload,
  knownChunks: ReadonlyMap<string, Buffer>,
  expectedSha256: string | null | undefined
): Buffer | null {
  if (!delta || !Array.isArray(delta.recipe) || typeof delta.missZlibB64 !== 'string') return null
  let missBuf: Buffer
  try {
    const compressed = Buffer.from(delta.missZlibB64, 'base64')
    missBuf = compressed.length > 0 ? inflateSync(compressed, { maxOutputLength: MAX_PDF_INFLATE_BYTES }) : Buffer.alloc(0)
  } catch {
    return null
  }

  const parts: Buffer[] = []
  let totalBytes = 0
  for (const step of delta.recipe) {
    if (typeof step === 'string') {
      const hit = knownChunks.get(step)
      if (!hit) return null
      parts.push(hit)
      totalBytes += hit.length
    } else if (Array.isArray(step) && step.length === 2) {
      const [off, len] = step
      if (
        !Number.isInteger(off) ||
        !Number.isInteger(len) ||
        off < 0 ||
        len < 0 ||
        off + len > missBuf.length
      ) {
        return null
      }
      parts.push(missBuf.subarray(off, off + len))
      totalBytes += len
    } else {
      return null
    }
    if (totalBytes > MAX_PDF_INFLATE_BYTES) return null
  }

  const out = Buffer.concat(parts, totalBytes)
  if (expectedSha256) {
    const actualSha = createHash('sha256').update(out).digest('hex')
    if (actualSha !== expectedSha256) return null
  }
  return out
}

const DRAFT_GRAPHICX_SNIPPET = '\\PassOptionsToPackage{draft}{graphicx}'

/**
 * Injects `\PassOptionsToPackage{draft}{graphicx}` directly before the first non-comment
 * `\documentclass` on the SAME line so SyncTeX and compiler diagnostic line numbers never shift.
 */
export function injectDraftGraphicx(texText: string): string {
  if (!texText || texText.includes(DRAFT_GRAPHICX_SNIPPET)) return texText
  const lines = texText.split(/(\r\n|\n|\r)/)
  for (let i = 0; i < lines.length; i += 2) {
    const line = lines[i]
    // Find unescaped comment start (%)
    let commentIdx = -1
    for (let j = 0; j < line.length; j += 1) {
      if (line[j] === '\\') {
        j += 1
        continue
      }
      if (line[j] === '%') {
        commentIdx = j
        break
      }
    }
    const codePart = commentIdx >= 0 ? line.slice(0, commentIdx) : line
    const match = /\\documentclass\b/.exec(codePart)
    if (match && match.index !== undefined) {
      lines[i] = `${line.slice(0, match.index)}${DRAFT_GRAPHICX_SNIPPET}${line.slice(match.index)}`
      return lines.join('')
    }
  }
  return texText
}
