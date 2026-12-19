// Ask an Agent (#7): parse, validate, and consume `.lumen/agent-suggestions/*.json`
// into ReviewSuggestion items (source: 'agent'). Handles malformed JSON gracefully.
import { createHash } from 'node:crypto'
import * as fs from 'node:fs/promises'
import * as path from 'node:path'
import type { ReviewAnchor, ReviewSuggestion } from '../../src/protocol'
import { isSensitiveRelPath, relativeSegments } from '../tex/paths'
import type { CompileTransport, HelperOp } from '../transport/index'

export const AGENT_SUGGESTIONS_DIR = '.lumen/agent-suggestions'
const MAX_SUGGESTION_FILE_BYTES = 1024 * 1024

export interface RawAgentSuggestionItem {
  file: string
  line: number
  original: string
  proposed: string
  rationale?: string
}

export interface ParsedSuggestionsResult {
  ok: boolean
  suggestions: ReviewSuggestion[]
  error?: string
}

function clampLine(n: number, maxLines: number): number {
  return Math.max(1, Math.min(maxLines, n))
}

function buildAnchor(
  relFile: string,
  line: number,
  original: string,
  fileText: string | null
): ReviewAnchor {
  if (fileText === null) {
    return {
      file: relFile,
      line,
      startCol: 0,
      endCol: original.length,
      anchorText: original,
      beforeText: '',
      afterText: '',
      originalText: original
    }
  }

  const lines = fileText.split('\n')
  const targetLine = clampLine(line, Math.max(1, lines.length))
  const lineOffsets: number[] = [0]
  for (let i = 0; i < lines.length - 1; i += 1) {
    lineOffsets.push(lineOffsets[i] + lines[i].length + 1)
  }

  let matchOffset = -1
  if (original.length > 0) {
    // Search near targetLine first (±15 lines), then fallback to full file
    const startSearchLine = Math.max(0, targetLine - 1 - 15)
    const endSearchLine = Math.min(lines.length - 1, targetLine - 1 + 15)
    const windowStart = lineOffsets[startSearchLine] ?? 0
    const windowEnd = (lineOffsets[endSearchLine] ?? 0) + (lines[endSearchLine]?.length ?? 0)
    const windowSlice = fileText.slice(windowStart, windowEnd)
    const nearIdx = windowSlice.indexOf(original)
    if (nearIdx !== -1) {
      matchOffset = windowStart + nearIdx
    } else {
      const targetOffset = lineOffsets[targetLine - 1] ?? 0
      const forward = fileText.indexOf(original, targetOffset)
      matchOffset = forward !== -1 ? forward : fileText.indexOf(original)
    }
  }

  if (matchOffset !== -1) {
    const beforeAll = fileText.slice(0, matchOffset)
    let matchedLine = 1
    for (let i = 0; i < beforeAll.length; i += 1) {
      if (beforeAll.charCodeAt(i) === 10) matchedLine += 1
    }
    const lineStart = beforeAll.lastIndexOf('\n') + 1
    const startCol = matchOffset - lineStart
    const firstNl = original.indexOf('\n')
    const endCol = firstNl === -1 ? startCol + original.length : lines[matchedLine - 1]?.length ?? startCol
    return {
      file: relFile,
      line: matchedLine,
      startCol,
      endCol,
      anchorText: original,
      beforeText: fileText.slice(Math.max(0, matchOffset - 32), matchOffset),
      afterText: fileText.slice(matchOffset + original.length, Math.min(fileText.length, matchOffset + original.length + 32)),
      originalText: original
    }
  }

  const lineText = lines[targetLine - 1] ?? ''
  return {
    file: relFile,
    line: targetLine,
    startCol: 0,
    endCol: lineText.length,
    anchorText: original || lineText,
    beforeText: lines[targetLine - 2] ?? '',
    afterText: lines[targetLine] ?? '',
    originalText: original || lineText
  }
}

export async function parseAgentSuggestionsJson(
  rawJson: string,
  {
    requestId = 'agent',
    agent = { kind: 'agent', label: 'Agent' },
    readFile,
    now = Date.now()
  }: {
    requestId?: string
    agent?: { kind: string; label: string }
    readFile?: (relPath: string) => Promise<string | null>
    now?: number
  } = {}
): Promise<ParsedSuggestionsResult> {
  let parsed: unknown
  try {
    parsed = JSON.parse(rawJson)
  } catch {
    return { ok: false, suggestions: [], error: 'Malformed JSON in agent suggestions file.' }
  }

  let itemsRaw: unknown[] | null = null
  let resolvedAgent = agent
  if (Array.isArray(parsed)) {
    itemsRaw = parsed
  } else if (parsed && typeof parsed === 'object') {
    const obj = parsed as Record<string, unknown>
    if (Array.isArray(obj.suggestions)) {
      itemsRaw = obj.suggestions
    }
    if (obj.agent && typeof obj.agent === 'object') {
      const a = obj.agent as Record<string, unknown>
      if (typeof a.kind === 'string' && a.kind.trim()) {
        resolvedAgent = {
          kind: a.kind.trim(),
          label: typeof a.label === 'string' && a.label.trim() ? a.label.trim() : a.kind.trim()
        }
      }
    }
  }

  if (!itemsRaw) {
    return { ok: false, suggestions: [], error: 'Agent suggestions JSON must be an array of suggestion objects.' }
  }

  const fileCache = new Map<string, string | null>()
  const suggestions: ReviewSuggestion[] = []

  for (let idx = 0; idx < itemsRaw.length; idx += 1) {
    const rawItem = itemsRaw[idx]
    if (!rawItem || typeof rawItem !== 'object') continue
    const item = rawItem as Record<string, unknown>
    if (typeof item.file !== 'string' || !item.file.trim()) continue
    const segs = relativeSegments(item.file.trim())
    if (!segs || segs.length === 0) continue
    const relFile = segs.join('/')
    if (isSensitiveRelPath(relFile)) continue

    if (typeof item.line !== 'number' || !Number.isInteger(item.line) || item.line < 1) continue
    if (typeof item.original !== 'string' || typeof item.proposed !== 'string') continue

    let fileText: string | null = null
    if (readFile) {
      if (!fileCache.has(relFile)) {
        fileCache.set(relFile, await readFile(relFile).catch(() => null))
      }
      fileText = fileCache.get(relFile) ?? null
    }

    const anchor = buildAnchor(relFile, item.line, item.original, fileText)
    const digest = createHash('sha256')
      .update(`${requestId}|${idx}|${relFile}|${item.line}|${item.original}|${item.proposed}`)
      .digest('hex')
      .slice(0, 12)
    const rationale = typeof item.rationale === 'string' && item.rationale.trim() ? item.rationale.trim() : undefined

    suggestions.push({
      id: `agent_${digest}`,
      anchor,
      proposedText: item.proposed,
      author: resolvedAgent.label,
      ...(rationale ? { rationale } : {}),
      status: 'pending',
      source: 'agent',
      agent: { kind: resolvedAgent.kind, label: resolvedAgent.label },
      createdAt: now,
      updatedAt: now
    })
  }

  if (itemsRaw.length > 0 && suggestions.length === 0) {
    return {
      ok: false,
      suggestions: [],
      error: 'No valid suggestion objects could be parsed from agent suggestions file.'
    }
  }

  return { ok: true, suggestions }
}

export interface CollectAgentSuggestionsResult {
  suggestions: ReviewSuggestion[]
  consumedFiles: string[]
  zeroParsedFiles: string[]
  errors: Array<{ file: string; error: string }>
}

export async function collectAgentSuggestions({
  projectDir,
  transport,
  readProjectFile,
  defaultAgent = { kind: 'agent', label: 'Agent' }
}: {
  projectDir: string
  transport: CompileTransport
  readProjectFile?: (relPath: string) => Promise<string | null>
  defaultAgent?: { kind: string; label: string }
}): Promise<CollectAgentSuggestionsResult> {
  const suggestions: ReviewSuggestion[] = []
  const consumedFiles: string[] = []
  const zeroParsedFiles: string[] = []
  const errors: Array<{ file: string; error: string }> = []

  if (!projectDir) return { suggestions, consumedFiles, zeroParsedFiles, errors }

  if (transport.kind === 'ssh' && transport.execHelper) {
    const res = await transport
      .execHelper<{ files?: Array<{ name: string; text: string }> }>('agent_suggestions_read' as HelperOp, {
        workspaceRoot: projectDir
      })
      .catch(() => null)
    const files = res?.files ?? []
    const toConsume: string[] = []
    for (const file of files) {
      if (!file?.name || typeof file.text !== 'string') continue
      const parsed = await parseAgentSuggestionsJson(file.text, {
        requestId: file.name.replace(/\.json$/i, ''),
        agent: defaultAgent,
        readFile: readProjectFile
      })
      if (!parsed.ok) {
        errors.push({ file: file.name, error: parsed.error ?? 'Malformed JSON' })
        zeroParsedFiles.push(file.name)
      } else {
        suggestions.push(...parsed.suggestions)
        if (parsed.suggestions.length === 0) {
          zeroParsedFiles.push(file.name)
        }
      }
      toConsume.push(file.name)
    }
    if (toConsume.length > 0) {
      await transport
        .execHelper('agent_suggestions_consume' as HelperOp, {
          workspaceRoot: projectDir,
          names: toConsume
        })
        .catch(() => null)
      consumedFiles.push(...toConsume)
    }
    return { suggestions, consumedFiles, zeroParsedFiles, errors }
  }

  // Local filesystem
  const dir = path.join(projectDir, AGENT_SUGGESTIONS_DIR)
  const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => [])
  const jsonFiles = entries
    .filter((e) => e.isFile() && e.name.endsWith('.json') && !e.name.endsWith('.consumed.json'))
    .map((e) => e.name)
    .sort()

  if (jsonFiles.length === 0) return { suggestions, consumedFiles, zeroParsedFiles, errors }

  const processedDir = path.join(dir, '.processed')
  await fs.mkdir(processedDir, { recursive: true }).catch(() => {})

  for (const name of jsonFiles) {
    const full = path.join(dir, name)
    const st = await fs.stat(full).catch(() => null)
    if (!st || !st.isFile()) continue
    if (st.size > MAX_SUGGESTION_FILE_BYTES) {
      errors.push({ file: name, error: `Agent suggestion file exceeds ${MAX_SUGGESTION_FILE_BYTES} bytes.` })
      zeroParsedFiles.push(name)
      const dest = path.join(processedDir, `${Date.now()}-${name}`)
      await fs.rename(full, dest).catch(async () => {
        await fs.rm(full, { force: true }).catch(() => {})
      })
      consumedFiles.push(name)
      continue
    }
    const raw = await fs.readFile(full, 'utf8').catch(() => null)
    if (raw === null) continue

    const parsed = await parseAgentSuggestionsJson(raw, {
      requestId: name.replace(/\.json$/i, ''),
      agent: defaultAgent,
      readFile: readProjectFile
    })
    if (!parsed.ok) {
      errors.push({ file: name, error: parsed.error ?? 'Malformed JSON' })
      zeroParsedFiles.push(name)
    } else {
      suggestions.push(...parsed.suggestions)
      if (parsed.suggestions.length === 0) {
        zeroParsedFiles.push(name)
      }
    }

    const dest = path.join(processedDir, `${Date.now()}-${name}`)
    await fs.rename(full, dest).catch(async () => {
      await fs.rm(full, { force: true }).catch(() => {})
    })
    consumedFiles.push(name)
  }

  return { suggestions, consumedFiles, zeroParsedFiles, errors }
}
