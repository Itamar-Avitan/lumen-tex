// Self-healing recursive conflict-marker parser, git-history fallback, and semantic LWW merger for Storage v2 records.
import { execFile } from 'node:child_process'
import * as fs from 'node:fs/promises'

export interface ConflictParseResult {
  ours: string
  theirs: string
}

const CONFLICT_RE = /^(?:<<<<<<< |=======$|>>>>>>> )/m
const MAX_NESTING_DEPTH = 16
export const MAX_HEAL_STEPS = 256

export function hasConflictMarkers(text: string): boolean {
  return CONFLICT_RE.test(text)
}

export function parseConflictMarkers(text: string): ConflictParseResult | null {
  const lines = text.split(/\r?\n/)
  const oursLines: string[] = []
  const theirsLines: string[] = []
  let state: 'common' | 'ours' | 'base' | 'theirs' = 'common'
  let depth = 0
  let sawConflict = false

  for (const line of lines) {
    if (line.startsWith('<<<<<<< ')) {
      if (state === 'common') {
        state = 'ours'
        depth = 1
        sawConflict = true
        continue
      }
      if (depth >= MAX_NESTING_DEPTH) return null
      depth += 1
      if (state === 'ours') oursLines.push(line)
      else if (state === 'theirs') theirsLines.push(line)
      continue
    }

    if (line.startsWith('||||||| ')) {
      if (depth === 1 && state === 'ours') {
        state = 'base'
        continue
      }
      if (depth > 1) {
        if (state === 'ours') oursLines.push(line)
        else if (state === 'theirs') theirsLines.push(line)
        continue
      }
      return null
    }

    if (line === '=======') {
      if (depth === 1 && (state === 'ours' || state === 'base')) {
        state = 'theirs'
        continue
      }
      if (depth > 1) {
        if (state === 'ours') oursLines.push(line)
        else if (state === 'theirs') theirsLines.push(line)
        continue
      }
      return null
    }

    if (line.startsWith('>>>>>>> ')) {
      if (depth === 1 && state === 'theirs') {
        depth = 0
        state = 'common'
        continue
      }
      if (depth > 1) {
        depth -= 1
        if (state === 'ours') oursLines.push(line)
        else if (state === 'theirs') theirsLines.push(line)
        continue
      }
      return null
    }

    if (state === 'common') {
      oursLines.push(line)
      theirsLines.push(line)
    } else if (state === 'ours') {
      oursLines.push(line)
    } else if (state === 'theirs') {
      theirsLines.push(line)
    }
    // state === 'base' at depth === 1 is skipped (diff3 common ancestor)
  }

  if (!sawConflict || state !== 'common' || depth !== 0) return null
  return {
    ours: oursLines.join('\n'),
    theirs: theirsLines.join('\n')
  }
}

interface StatusReg {
  value: string
  at: number
  by: string
}

interface DeletedReg {
  at: number
  by: string
}

function parseStatusReg(raw: unknown): StatusReg | null {
  if (!raw || typeof raw !== 'object') return null
  const r = raw as Record<string, unknown>
  if (typeof r.value !== 'string') return null
  return {
    value: r.value,
    at: typeof r.at === 'number' && Number.isFinite(r.at) ? r.at : 0,
    by: typeof r.by === 'string' ? r.by : ''
  }
}

function parseDeletedReg(raw: unknown): DeletedReg | null {
  if (!raw || typeof raw !== 'object') return null
  const r = raw as Record<string, unknown>
  if (typeof r.at !== 'number' || !Number.isFinite(r.at)) return null
  return {
    at: r.at,
    by: typeof r.by === 'string' ? r.by : ''
  }
}

function pickNewerStatus(a: StatusReg | null, b: StatusReg | null): StatusReg | null {
  if (!a) return b
  if (!b) return a
  if (b.at > a.at) return b
  if (a.at > b.at) return a
  return b.by > a.by ? b : a
}

export function mergeRecordsSemantic(
  ours: Record<string, unknown>,
  theirs: Record<string, unknown>,
  opts: { latestReplyAt?: number } = {}
): Record<string, unknown> {
  const merged: Record<string, unknown> = { ...ours }

  // Status LWW register
  const sOurs = parseStatusReg(ours.status)
  const sTheirs = parseStatusReg(theirs.status)
  const winningStatus = pickNewerStatus(sOurs, sTheirs)
  if (winningStatus) {
    merged.status = winningStatus
  }

  // Anchor from side with greater status.at / reanchoredAt
  const oursTime = Math.max(
    sOurs?.at ?? 0,
    typeof ours.reanchoredAt === 'number' ? ours.reanchoredAt : 0
  )
  const theirsTime = Math.max(
    sTheirs?.at ?? 0,
    typeof theirs.reanchoredAt === 'number' ? theirs.reanchoredAt : 0
  )
  if (theirsTime > oursTime && theirs.anchor && typeof theirs.anchor === 'object') {
    merged.anchor = theirs.anchor
  }

  // Tombstone: earliest non-null tombstone unless the other side has a later reply
  const dOurs = parseDeletedReg(ours.deleted)
  const dTheirs = parseDeletedReg(theirs.deleted)
  const replyCutoff = opts.latestReplyAt ?? 0
  if (dOurs && dTheirs) {
    merged.deleted = dOurs.at <= dTheirs.at ? dOurs : dTheirs
  } else if (dOurs || dTheirs) {
    const tomb = (dOurs ?? dTheirs)!
    merged.deleted = replyCutoff > tomb.at ? null : tomb
  } else {
    merged.deleted = null
  }

  // home: non-null wins
  if (ours.home != null) {
    merged.home = ours.home
  } else if (theirs.home != null) {
    merged.home = theirs.home
  }

  // editedAt for replies: latest timestamp
  if (typeof ours.editedAt === 'number' || typeof theirs.editedAt === 'number') {
    const eo = typeof ours.editedAt === 'number' ? ours.editedAt : 0
    const et = typeof theirs.editedAt === 'number' ? theirs.editedAt : 0
    merged.editedAt = Math.max(eo, et) || null
    if (et > eo && typeof theirs.text === 'string') {
      merged.text = theirs.text
    }
  }

  return merged
}

function parseRecordObject(text: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(text)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    return parsed as Record<string, unknown>
  } catch {
    return null
  }
}

function resolveSideRecursive(
  text: string,
  opts: { latestReplyAt?: number },
  depth: number,
  budget: { remaining: number } = { remaining: MAX_HEAL_STEPS }
): Record<string, unknown> | null {
  if (depth > MAX_NESTING_DEPTH || budget.remaining <= 0) return null
  budget.remaining -= 1
  if (!hasConflictMarkers(text)) {
    return parseRecordObject(text)
  }
  const parsedMarkers = parseConflictMarkers(text)
  if (!parsedMarkers) return null
  const ours = resolveSideRecursive(parsedMarkers.ours, opts, depth + 1, budget)
  const theirs = resolveSideRecursive(parsedMarkers.theirs, opts, depth + 1, budget)
  if (ours && theirs) return mergeRecordsSemantic(ours, theirs, opts)
  return null
}

function findInnermostConflictBlock(
  lines: string[]
): { start: number; sep: number; end: number; base: number } | null {
  let start = -1
  let base = -1
  let sep = -1
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]
    if (line.startsWith('<<<<<<< ')) {
      start = i
      base = -1
      sep = -1
    } else if (start !== -1 && sep === -1 && line.startsWith('||||||| ')) {
      base = i
    } else if (start !== -1 && line === '=======') {
      sep = i
    } else if (start !== -1 && sep !== -1 && line.startsWith('>>>>>>> ')) {
      return { start, sep, end: i, base }
    }
  }
  return null
}

function healInnermostIteratively(
  rawText: string,
  opts: { latestReplyAt?: number },
  depth = 0,
  budget: { remaining: number } = { remaining: MAX_HEAL_STEPS }
): Record<string, unknown> | null {
  if (depth > MAX_NESTING_DEPTH || budget.remaining <= 0) return null
  budget.remaining -= 1
  if (!hasConflictMarkers(rawText)) {
    return parseRecordObject(rawText)
  }
  const lines = rawText.split(/\r?\n/)
  const block = findInnermostConflictBlock(lines)
  if (!block) return null

  const oursSliceEnd = block.base !== -1 ? block.base : block.sep
  const oursInner = lines.slice(block.start + 1, oursSliceEnd)
  const theirsInner = lines.slice(block.sep + 1, block.end)
  const before = lines.slice(0, block.start)
  const after = lines.slice(block.end + 1)

  const candOurs = [...before, ...oursInner, ...after].join('\n')
  const candTheirs = [...before, ...theirsInner, ...after].join('\n')

  const recOurs = healInnermostIteratively(candOurs, opts, depth + 1, budget)
  const recTheirs = healInnermostIteratively(candTheirs, opts, depth + 1, budget)
  if (recOurs && recTheirs) return mergeRecordsSemantic(recOurs, recTheirs, opts)
  return null
}

export function healConflictedRecord(
  rawText: string,
  opts: { latestReplyAt?: number } = {}
):
  | { ok: true; record: Record<string, unknown> }
  | { ok: false; conflicted: true; rawText: string } {
  const budget = { remaining: MAX_HEAL_STEPS }
  const recursive = resolveSideRecursive(rawText, opts, 0, budget)
  if (recursive) {
    return { ok: true, record: recursive }
  }

  const iterative = healInnermostIteratively(rawText, opts, 0, budget)
  if (iterative) {
    return { ok: true, record: iterative }
  }

  return { ok: false, conflicted: true, rawText }
}

function runGitReadOnly(cwd: string, args: string[], timeoutMs = 5000): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(
      'git',
      ['-C', cwd, ...args],
      {
        cwd,
        timeout: timeoutMs,
        maxBuffer: 512 * 1024,
        windowsHide: true,
        env: {
          ...process.env,
          GIT_CONFIG_NOSYSTEM: '1',
          GIT_CONFIG_GLOBAL: '/dev/null',
          GIT_TERMINAL_PROMPT: '0'
        }
      },
      (err, stdout) => {
        if (err) resolve(null)
        else resolve(typeof stdout === 'string' ? stdout : String(stdout ?? ''))
      }
    )
  })
}

export function parseJsonVersionsFromGitLogPatch(patchText: string): Array<Record<string, unknown>> {
  const records: Array<Record<string, unknown>> = []
  if (!patchText) return records
  const chunks = patchText.split(/^commit [0-9a-f]{40}\b.*$/m)
  for (const chunk of chunks) {
    const hunkMatch = /^@@ -0,0 \+\d+(?:,\d+)? @@.*\r?\n([\s\S]*)$/m.exec(chunk)
    if (!hunkMatch) continue
    const added = hunkMatch[1]
      .split(/\r?\n/)
      .filter((ln) => ln.startsWith('+') && !ln.startsWith('+++'))
      .map((ln) => ln.slice(1))
      .join('\n')
    if (hasConflictMarkers(added)) continue
    const rec = parseRecordObject(added)
    if (rec) records.push(rec)
  }
  return records
}

export async function healConflictedRecordWithGitFallback({
  rawText,
  projectDir,
  rel,
  latestReplyAt
}: {
  rawText: string
  projectDir?: string
  rel?: string
  latestReplyAt?: number
}): Promise<
  | { ok: true; record: Record<string, unknown>; viaGitHistory?: boolean }
  | { ok: false; conflicted: true; rawText: string }
> {
  const syncRes = healConflictedRecord(rawText, { latestReplyAt })
  if (syncRes.ok) return syncRes

  if (!projectDir || !rel || rel.startsWith('-') || rel.includes('\0') || rel.includes('..')) {
    return syncRes
  }

  const realRoot = await fs.realpath(projectDir).catch(() => null)
  if (!realRoot) return syncRes

  const logPatch = await runGitReadOnly(realRoot, ['log', '-n', '5', '-p', '--', rel])
  if (!logPatch) return syncRes

  const candidates: Array<Record<string, unknown>> = []
  const commitRe = /^commit ([0-9a-f]{40})\b/gm
  const shas: string[] = []
  for (const m of logPatch.matchAll(commitRe)) {
    if (m[1]) shas.push(m[1])
  }

  for (const sha of shas.slice(0, 5)) {
    const fileText = await runGitReadOnly(realRoot, ['show', `${sha}:${rel}`])
    if (!fileText || hasConflictMarkers(fileText)) continue
    const rec = parseRecordObject(fileText)
    if (rec) candidates.push(rec)
  }

  if (candidates.length === 0) {
    candidates.push(...parseJsonVersionsFromGitLogPatch(logPatch))
  }

  if (candidates.length === 0) return syncRes

  let merged = candidates[0]
  for (let i = 1; i < candidates.length; i += 1) {
    merged = mergeRecordsSemantic(merged, candidates[i], { latestReplyAt })
  }
  return { ok: true, record: merged, viaGitHistory: true }
}
