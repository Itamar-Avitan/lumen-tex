// Pure Git conflict-marker parser & reassembler (supports standard 2-way and diff3 markers).

export interface ConflictCommonSegment {
  kind: 'common'
  text: string
}

export interface ConflictHunkSegment {
  kind: 'conflict'
  id: number
  oursLabel: string
  theirsLabel: string
  ours: string
  theirs: string
  base?: string
  startLine: number
}

export type ConflictSegment = ConflictCommonSegment | ConflictHunkSegment

export type HunkChoice = 'ours' | 'theirs' | 'both' | { custom: string }

const MARKER_START = /^<{7}(?: (.*))?$/
const MARKER_BASE = /^\|{7}(?: (.*))?$/
const MARKER_SEP = /^={7}$/
const MARKER_END = /^>{7}(?: (.*))?$/

/**
 * Parse a file containing standard Git conflict markers into alternating common and conflict segments.
 * Preserves original line endings (`\n` vs `\r\n`) inside each segment.
 */
export function parseGitConflicts(text: string): ConflictSegment[] {
  const eol = text.includes('\r\n') ? '\r\n' : '\n'
  const lines = text.split(/\r?\n/)
  const segments: ConflictSegment[] = []
  let commonLines: string[] = []
  let hunkId = 0

  const flushCommon = () => {
    if (commonLines.length === 0) return
    segments.push({ kind: 'common', text: commonLines.join(eol) })
    commonLines = []
  }

  let i = 0
  while (i < lines.length) {
    const startMatch = MARKER_START.exec(lines[i])
    if (!startMatch) {
      commonLines.push(lines[i])
      i += 1
      continue
    }

    const startIdx = i
    const oursLabel = (startMatch[1] || 'HEAD').trim()
    const oursLines: string[] = []
    let baseLines: string[] | undefined
    const theirsLines: string[] = []
    let state: 'ours' | 'base' | 'theirs' = 'ours'
    let endMatch: RegExpExecArray | null = null
    let j = i + 1

    while (j < lines.length) {
      const ln = lines[j]
      if (state === 'ours' && MARKER_BASE.test(ln)) {
        state = 'base'
        baseLines = []
      } else if ((state === 'ours' || state === 'base') && MARKER_SEP.test(ln)) {
        state = 'theirs'
      } else if (state === 'theirs') {
        const em = MARKER_END.exec(ln)
        if (em) {
          endMatch = em
          break
        }
        theirsLines.push(ln)
      } else if (state === 'ours') {
        oursLines.push(ln)
      } else if (state === 'base') {
        baseLines?.push(ln)
      }
      j += 1
    }

    if (!endMatch) {
      // Unterminated conflict marker — treat as normal text so we never drop user lines.
      commonLines.push(lines[startIdx])
      i = startIdx + 1
      continue
    }

    flushCommon()
    segments.push({
      kind: 'conflict',
      id: hunkId++,
      oursLabel,
      theirsLabel: (endMatch[1] || 'remote').trim(),
      ours: oursLines.join(eol),
      theirs: theirsLines.join(eol),
      ...(baseLines !== undefined ? { base: baseLines.join(eol) } : {}),
      startLine: startIdx + 1
    })
    i = j + 1
  }

  flushCommon()
  return segments
}

export function countConflictHunks(segments: ConflictSegment[]): number {
  let n = 0
  for (const s of segments) {
    if (s.kind === 'conflict') n += 1
  }
  return n
}

export function resolveHunkText(hunk: ConflictHunkSegment, choice: HunkChoice, eol = '\n'): string {
  if (typeof choice === 'object') return choice.custom
  if (choice === 'ours') return hunk.ours
  if (choice === 'theirs') return hunk.theirs
  if (!hunk.ours) return hunk.theirs
  if (!hunk.theirs) return hunk.ours
  return `${hunk.ours}${eol}${hunk.theirs}`
}

/**
 * Reassemble full file content from parsed segments and a map of hunkId -> choice.
 * Returns null if any conflict hunk is still unresolved.
 */
export function assembleResolvedContent(
  segments: ConflictSegment[],
  choices: ReadonlyMap<number, HunkChoice>,
  eol = '\n'
): string | null {
  const parts: string[] = []
  for (const seg of segments) {
    if (seg.kind === 'common') {
      parts.push(seg.text)
    } else {
      const choice = choices.get(seg.id)
      if (!choice) return null
      const text = resolveHunkText(seg, choice, eol)
      // Omit empty hunk lines so choosing an empty side doesn't leave stray blank lines.
      if (text.length > 0) parts.push(text)
    }
  }
  return parts.join(eol)
}
