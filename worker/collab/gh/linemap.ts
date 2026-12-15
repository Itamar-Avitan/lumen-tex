// Monotone piecewise line mapping from `git diff -U0` hunks and PR commentable-line sets.

export interface U0Hunk {
  oldStart: number
  oldCount: number
  newStart: number
  newCount: number
}

export interface LineMap {
  mapOldToNew(oldLine: number): number | null
  mapNewToOld(newLine: number): number | null
}

const HUNK_HEADER_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/

export function parseU0Hunks(diffText: string): U0Hunk[] {
  const hunks: U0Hunk[] = []
  for (const line of diffText.split(/\r?\n/)) {
    const m = HUNK_HEADER_RE.exec(line)
    if (!m) continue
    hunks.push({
      oldStart: Number.parseInt(m[1], 10),
      oldCount: m[2] !== undefined ? Number.parseInt(m[2], 10) : 1,
      newStart: Number.parseInt(m[3], 10),
      newCount: m[4] !== undefined ? Number.parseInt(m[4], 10) : 1
    })
  }
  return hunks
}

export function buildLineMapFromHunks(hunks: U0Hunk[]): LineMap {
  const sorted = hunks.slice().sort((a, b) => a.oldStart - b.oldStart || a.newStart - b.newStart)

  return {
    mapOldToNew(oldLine: number): number | null {
      if (oldLine < 1) return null
      let delta = 0
      for (const h of sorted) {
        if (h.oldCount === 0) {
          // Pure insertion after oldStart: lines <= oldStart stay before insertion, lines > oldStart shift
          if (oldLine > h.oldStart) {
            delta += h.newCount
            continue
          }
          break
        }
        const hEnd = h.oldStart + h.oldCount - 1
        if (oldLine < h.oldStart) break
        if (oldLine <= hEnd) return null // inside modified/deleted hunk
        delta += h.newCount - h.oldCount
      }
      return oldLine + delta
    },

    mapNewToOld(newLine: number): number | null {
      if (newLine < 1) return null
      let delta = 0
      for (const h of sorted) {
        if (h.newCount === 0) {
          // Pure deletion after newStart
          if (newLine > h.newStart) {
            delta -= h.oldCount
            continue
          }
          break
        }
        const hEnd = h.newStart + h.newCount - 1
        if (newLine < h.newStart) break
        if (newLine <= hEnd) return null // inside added/modified hunk
        delta += h.oldCount - h.newCount
      }
      return newLine + delta
    }
  }
}

export function buildLineMapFromDiffU0(diffText: string): LineMap {
  return buildLineMapFromHunks(parseU0Hunks(diffText))
}

export function buildCommentableLines(patchText: string): Set<number> {
  const commentable = new Set<number>()
  let newLine = 0
  let inHunk = false
  for (const line of patchText.split(/\r?\n/)) {
    const m = HUNK_HEADER_RE.exec(line)
    if (m) {
      newLine = Number.parseInt(m[3], 10)
      inHunk = true
      continue
    }
    if (!inHunk) continue
    if (line.startsWith('+') && !line.startsWith('+++')) {
      commentable.add(newLine)
      newLine += 1
    } else if (line.startsWith(' ')) {
      commentable.add(newLine)
      newLine += 1
    } else if (line.startsWith('-') && !line.startsWith('---')) {
      // deleted line on LEFT side; RIGHT line does not advance
    } else if (line.startsWith('diff --git ')) {
      inHunk = false
    }
  }
  return commentable
}
