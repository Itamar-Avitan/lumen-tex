// GitHub PR review thread <-> Lumen ReviewThread/ReviewSuggestion conversion,
// ```suggestion fence parsing/building, common prefix/suffix column narrowing, and fidelity selection.
import * as path from 'node:path'
import type {
  ReviewAnchor,
  ReviewExternalRef,
  ReviewMessage,
  ReviewSuggestion,
  ReviewThread
} from '../../../src/protocol'
import type { LineMap } from './linemap'

export interface GraphqlReviewComment {
  id: string
  databaseId: number
  body: string
  createdAt: string
  updatedAt: string
  url: string
  author: { login: string } | null
  commit: { oid: string } | null
  originalCommit: { oid: string } | null
}

export interface GraphqlReviewThreadNode {
  id: string
  isResolved: boolean
  isOutdated: boolean
  path: string
  diffSide: 'LEFT' | 'RIGHT' | null
  subjectType: 'LINE' | 'FILE' | null
  line: number | null
  startLine: number | null
  originalLine: number | null
  originalStartLine: number | null
  comments: { nodes: GraphqlReviewComment[] }
}

const MARKER_RE = /<!--\s*lumen-tex:([^>]+?)\s*-->/i
const ITEM_ID_RE = /\bitem=([A-Za-z0-9_-]{1,80})\b/
const OP_ID_RE = /\bop=([A-Za-z0-9_-]{1,80})\b/

export function extractLumenMarker(body: string): { itemId: string | null; opId: string | null; cleanBody: string } {
  const m = MARKER_RE.exec(body)
  if (!m) return { itemId: null, opId: null, cleanBody: body.trim() }
  const itemM = ITEM_ID_RE.exec(m[1])
  const opM = OP_ID_RE.exec(m[1])
  const cleanBody = (body.slice(0, m.index) + body.slice(m.index + m[0].length)).trim()
  return {
    itemId: itemM ? itemM[1] : null,
    opId: opM ? opM[1] : null,
    cleanBody
  }
}

export function parseSuggestionBlocks(body: string): {
  blocks: Array<{ proposedText: string }>
  rationale: string
} {
  const normalized = body.replace(/\r\n/g, '\n')
  const lines = normalized.split('\n')
  const blocks: Array<{ proposedText: string }> = []
  const outsideLines: string[] = []

  let inFence = false
  let fenceTicks = 0
  let isSuggestion = false
  let openLine = ''
  let buf: string[] = []

  for (const line of lines) {
    if (!inFence) {
      const openM = /^(`{3,})\s*(.*)$/.exec(line)
      if (openM) {
        inFence = true
        fenceTicks = openM[1].length
        isSuggestion = openM[2].trim().toLowerCase() === 'suggestion'
        openLine = line
        buf = []
        if (!isSuggestion) outsideLines.push(line)
        continue
      }
      outsideLines.push(line)
    } else {
      const closeRe = new RegExp(`^\`{${fenceTicks},}\\s*$`)
      if (closeRe.test(line)) {
        if (isSuggestion) {
          blocks.push({ proposedText: buf.join('\n') })
        } else {
          outsideLines.push(line)
        }
        inFence = false
        fenceTicks = 0
        isSuggestion = false
        openLine = ''
        buf = []
        continue
      }
      if (isSuggestion) {
        buf.push(line)
      } else {
        outsideLines.push(line)
      }
    }
  }

  // Unterminated suggestion fence -> surface as plain comment instead of dropping
  if (inFence && isSuggestion) {
    outsideLines.push(openLine, ...buf)
  }

  return {
    blocks,
    rationale: outsideLines.join('\n').trim()
  }
}

export function narrowSuggestionSpan(
  baseLines: string[],
  proposedText: string
): {
  lineOffset: number
  startCol: number
  endCol: number
  originalText: string
  proposedText: string
} {
  const propLines = proposedText.replace(/\r\n/g, '\n').split('\n')
  if (baseLines.length === 1 && propLines.length === 1) {
    const a = baseLines[0]
    const b = propLines[0]
    let p = 0
    while (p < a.length && p < b.length && a.charCodeAt(p) === b.charCodeAt(p)) p += 1
    let sa = a.length
    let sb = b.length
    while (sa > p && sb > p && a.charCodeAt(sa - 1) === b.charCodeAt(sb - 1)) {
      sa -= 1
      sb -= 1
    }
    return {
      lineOffset: 0,
      startCol: p,
      endCol: sa,
      originalText: a.slice(p, sa),
      proposedText: b.slice(p, sb)
    }
  }

  if (baseLines.length === propLines.length && baseLines.length > 1) {
    let firstDiff = 0
    while (firstDiff < baseLines.length && baseLines[firstDiff] === propLines[firstDiff]) firstDiff += 1
    let lastDiff = baseLines.length - 1
    while (lastDiff > firstDiff && baseLines[lastDiff] === propLines[lastDiff]) lastDiff -= 1

    if (firstDiff === lastDiff) {
      const narrowed = narrowSuggestionSpan([baseLines[firstDiff]], propLines[firstDiff])
      return { ...narrowed, lineOffset: firstDiff }
    }
  }

  const joinedOrig = baseLines.join('\n')
  return {
    lineOffset: 0,
    startCol: 0,
    endCol: baseLines[baseLines.length - 1]?.length ?? 0,
    originalText: joinedOrig,
    proposedText: propLines.join('\n')
  }
}

export function buildSuggestionBody(
  rationale: string,
  baseLines: string[],
  startCol: number,
  endCol: number,
  proposedText: string,
  marker: string
): string {
  const newLines = baseLines.slice()
  if (newLines.length === 0) {
    newLines.push(proposedText)
  } else if (newLines.length === 1) {
    const line = newLines[0]
    const safeStart = Math.max(0, Math.min(startCol, line.length))
    const safeEnd = Math.max(safeStart, Math.min(endCol, line.length))
    newLines[0] = line.slice(0, safeStart) + proposedText + line.slice(safeEnd)
  } else {
    const first = newLines[0]
    const last = newLines[newLines.length - 1]
    const safeStart = Math.max(0, Math.min(startCol, first.length))
    const safeEnd = Math.max(0, Math.min(endCol, last.length))
    const combined = first.slice(0, safeStart) + proposedText + last.slice(safeEnd)
    newLines.splice(0, newLines.length, ...combined.split('\n'))
  }

  const blockContent = newLines.join('\n')
  const fence = blockContent.includes('```') ? '````' : '```'
  const head = rationale.trim() ? `${rationale.trim()}\n\n` : ''
  const tail = marker.trim() ? `\n\n${marker.trim()}` : ''
  return `${head}${fence}suggestion\n${blockContent}\n${fence}${tail}`
}

export function selectPublishFidelity(
  relPath: string,
  startLine: number,
  endLine: number,
  commentableByFile: Map<string, Set<number>>,
  filesInPr: Set<string>
): 'line' | 'file' | 'conversation' {
  const commentable = commentableByFile.get(relPath)
  if (commentable && startLine >= 1 && endLine >= startLine) {
    let allOk = true
    for (let ln = startLine; ln <= endLine; ln += 1) {
      if (!commentable.has(ln)) {
        allOk = false
        break
      }
    }
    if (allOk) return 'line'
  }
  if (filesInPr.has(relPath)) return 'file'
  return 'conversation'
}

export interface ConvertThreadContext {
  host: string
  owner: string
  repo: string
  prNumber: number
  projectRelToTop: string
  viewerLogin: string | null
  blobTextAtOid: string | null
  lineMap: LineMap | null
  workingText: string | null
}

export function repoRelToProjectRel(ghPath: string, projectRelToTop: string): { rel: string; outsideProject: boolean } {
  const cleanGh = ghPath.replace(/\\/g, '/').replace(/^\/+/, '')
  const cleanPrefix = projectRelToTop.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
  if (!cleanPrefix) return { rel: cleanGh, outsideProject: false }
  const rel = path.posix.relative(cleanPrefix, cleanGh)
  if (rel.startsWith('..') || path.posix.isAbsolute(rel)) {
    return { rel: cleanGh, outsideProject: true }
  }
  return { rel: rel || cleanGh, outsideProject: false }
}

export function ghThreadToReviewItems(
  node: GraphqlReviewThreadNode,
  ctx: ConvertThreadContext
): { thread: ReviewThread; suggestions: ReviewSuggestion[]; linkedItemId: string | null } {
  const comments = node.comments?.nodes ?? []
  const first = comments[0]
  const oid = (node.isOutdated ? first?.originalCommit?.oid : first?.commit?.oid) ?? first?.commit?.oid ?? first?.originalCommit?.oid
  const rawEnd = (node.isOutdated ? node.originalLine : node.line) ?? node.line ?? node.originalLine ?? 1
  const rawStart = (node.isOutdated ? node.originalStartLine : node.startLine) ?? node.startLine ?? node.originalStartLine ?? rawEnd
  const startLine = Math.max(1, Math.min(rawStart, rawEnd))
  const endLine = Math.max(startLine, rawEnd)

  const { rel, outsideProject } = repoRelToProjectRel(node.path, ctx.projectRelToTop)
  const isFileLevel = node.subjectType === 'FILE' || outsideProject

  const oidLines = ctx.blobTextAtOid ? ctx.blobTextAtOid.replace(/\r\n/g, '\n').split('\n') : []
  const sliceAtOid = !isFileLevel && oidLines.length >= endLine ? oidLines.slice(startLine - 1, endLine) : []
  const anchorTextAtOid = sliceAtOid.join('\n')
  const beforeText = !isFileLevel && oidLines.length > 0 ? oidLines.slice(Math.max(0, startLine - 3), startLine - 1).join('\n') : ''
  const afterText = !isFileLevel && oidLines.length > 0 ? oidLines.slice(endLine, Math.min(oidLines.length, endLine + 2)).join('\n') : ''

  let mappedLine = startLine
  let mapping: ReviewExternalRef['mapping'] = 'unmapped'
  if (isFileLevel) {
    mappedLine = 1
    mapping = 'unmapped'
  } else if (ctx.lineMap && ctx.workingText) {
    const mStart = ctx.lineMap.mapOldToNew(startLine)
    const mEnd = ctx.lineMap.mapOldToNew(endLine)
    const workLines = ctx.workingText.replace(/\r\n/g, '\n').split('\n')
    if (mStart !== null && mEnd !== null && mEnd >= mStart && workLines.length >= mEnd) {
      const currentSlice = workLines.slice(mStart - 1, mEnd).join('\n')
      if (currentSlice === anchorTextAtOid || !anchorTextAtOid) {
        mappedLine = mStart
        mapping = 'exact'
      } else {
        mappedLine = mStart
        mapping = 'approximate'
      }
    } else {
      mapping = 'approximate'
    }
  } else if (!ctx.lineMap && anchorTextAtOid) {
    mapping = 'exact'
  }

  const anchor: ReviewAnchor = {
    file: outsideProject ? `Other files/${rel}` : rel,
    line: mappedLine,
    startCol: 0,
    endCol: isFileLevel ? 0 : sliceAtOid[sliceAtOid.length - 1]?.length ?? 0,
    anchorText: anchorTextAtOid,
    beforeText,
    afterText,
    originalText: anchorTextAtOid,
    ...(oid ? { baseCommit: oid } : {})
  }

  let linkedItemId: string | null = null
  const messages: ReviewMessage[] = []
  const suggestions: ReviewSuggestion[] = []
  const threadId = `gh-${node.id}`

  const external: ReviewExternalRef = {
    kind: 'github',
    host: ctx.host,
    owner: ctx.owner,
    repo: ctx.repo,
    pr: ctx.prNumber,
    threadNodeId: node.id,
    ...(first?.databaseId ? { rootCommentId: first.databaseId } : {}),
    ...(first?.url ? { url: first.url } : {}),
    ...(node.isOutdated ? { outdated: true } : {}),
    mapping
  }

  for (let i = 0; i < comments.length; i += 1) {
    const c = comments[i]
    const marker = extractLumenMarker(c.body)
    if (i === 0 && marker.itemId) linkedItemId = marker.itemId

    const login = c.author?.login ?? 'github-user'
    const displayAuthor = ctx.viewerLogin && login === ctx.viewerLogin ? 'you' : login
    const createdAt = Date.parse(c.createdAt) || Date.now()
    const { blocks, rationale } = parseSuggestionBlocks(marker.cleanBody)

    messages.push({
      id: `ghm-${c.databaseId || c.id}`,
      author: displayAuthor,
      text: marker.cleanBody,
      createdAt,
      external: { id: String(c.databaseId || c.id), ...(c.url ? { url: c.url } : {}) }
    })

    for (let bIdx = 0; bIdx < blocks.length; bIdx += 1) {
      const blk = blocks[bIdx]
      const narrowed =
        sliceAtOid.length > 0
          ? narrowSuggestionSpan(sliceAtOid, blk.proposedText)
          : {
              lineOffset: 0,
              startCol: 0,
              endCol: 0,
              originalText: '',
              proposedText: blk.proposedText
            }

      const sAnchor: ReviewAnchor = {
        ...anchor,
        line: mappedLine + narrowed.lineOffset,
        startCol: narrowed.startCol,
        endCol: narrowed.endCol,
        anchorText: narrowed.originalText,
        originalText: narrowed.originalText
      }

      let suggStatus: ReviewSuggestion['status'] = 'pending'
      if (node.isResolved) {
        const workLines = ctx.workingText ? ctx.workingText.replace(/\r\n/g, '\n').split('\n') : null
        const propLines = blk.proposedText.replace(/\r\n/g, '\n').split('\n')
        const appliedInWork =
          workLines !== null &&
          !isFileLevel &&
          mappedLine >= 1 &&
          mappedLine - 1 + propLines.length <= workLines.length &&
          workLines.slice(mappedLine - 1, mappedLine - 1 + propLines.length).join('\n') === propLines.join('\n')
        suggStatus = appliedInWork ? 'accepted' : 'rejected'
      }

      suggestions.push({
        id: `ghs-${c.databaseId || c.id}-${bIdx}`,
        anchor: sAnchor,
        proposedText: narrowed.proposedText,
        author: displayAuthor,
        ...(rationale ? { rationale } : {}),
        status: suggStatus,
        source: 'github',
        threadId,
        external,
        createdAt,
        updatedAt: Date.parse(c.updatedAt) || createdAt
      })
    }
  }

  const thread: ReviewThread = {
    id: threadId,
    externalId: node.id,
    external,
    anchor,
    status: node.isResolved ? 'resolved' : outsideProject ? 'drifted' : 'open',
    source: 'github',
    createdAt: messages[0]?.createdAt ?? Date.now(),
    updatedAt: messages[messages.length - 1]?.createdAt ?? Date.now(),
    messages
  }

  return { thread, suggestions, linkedItemId }
}
