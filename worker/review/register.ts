// Registers review.* RPC handlers (load, save compat, apply, migrate, setSharing, commit, importMarkup, exportMarkup).
import { createHash } from 'node:crypto'
import * as fs from 'node:fs/promises'
import * as path from 'node:path'
import type { OrcaWorkerApi } from 'orca/worker'
import type { CollabStatus, Loc, ReviewOp, ReviewSharing, ReviewState } from '../../src/protocol'
import { createCollabBackend } from '../collab/backend'
import { detectCollabStatus, hostKeyOf, invalidateCollabCache, sharingStorageKey } from '../collab/detect'
import { resolveGhRunner } from '../collab/gh/cli'
import { enqueueOutboxItem, flushOutbox } from '../collab/gh/outbox'
import { readCachedPrThreads, type CachedPrThreads } from '../collab/gh/threads'
import type { ResolvedTarget } from '../files'
import { exportLatexReviewMarkup, parseLatexReviewMarkup } from './markup'
import { migrateV1ToV2 } from './migrate'
import { loadReviewState, saveReviewState } from './store'
import { applyReviewOps } from './store-v2'

export interface ReviewRegisterDeps {
  resolveTarget(input: Loc): Promise<ResolvedTarget | null>
  getSessionFiles?(sessionId: string): Promise<Array<{ rel: string; text: string; sha256: string }>>
  getActiveFile?(sessionId: string): Promise<{ rel: string; text: string } | null>
  readProjectFile?(target: ResolvedTarget, rel: string): Promise<{ rel: string; text: string; sha256: string } | null>
}

function fail(code: string, message: string): never {
  throw Object.assign(new Error(`${code}: ${message}`), { code })
}

const MAX_EXPORT_RESPONSE_BYTES = 1024 * 1024

async function loadGithubOverlayContext(
  orca: OrcaWorkerApi,
  target: ResolvedTarget
): Promise<{ status: CollabStatus; ghCache: CachedPrThreads | null } | null> {
  try {
    const status = await detectCollabStatus({
      orca,
      projectDir: target.projectDir,
      transport: target.transport,
      workspace: target.workspace,
      emit: false
    })
    const pr = status.github?.pr
    if (!pr) return null
    const ghCache = await readCachedPrThreads(orca, pr.host, pr.owner, pr.repo, pr.number)
    return { status, ghCache }
  } catch {
    return null
  }
}

function applyGithubCacheOverlay(
  state: ReviewState,
  ctx: { status: CollabStatus; ghCache: CachedPrThreads | null } | null
): ReviewState {
  const pr = ctx?.status.github?.pr
  const ghCache = ctx?.ghCache
  if (!pr || !ghCache) return state

  const linkedGhIds = new Set(Object.values(ghCache.linkedNativeIds))
  const filteredThreads = state.threads.filter(
    (t) => !t.external?.threadNodeId || !linkedGhIds.has(`gh-${t.external.threadNodeId}`)
  )
  return {
    ...state,
    threads: [...filteredThreads, ...ghCache.threads],
    suggestions: [...state.suggestions, ...ghCache.suggestions],
    meta: {
      ...(state.meta ?? { layout: 'none', revision: '', itemRevs: {} }),
      external: {
        github: {
          pr: pr.number,
          stale: ctx.status.github?.stale ?? false,
          fetchedAt: ghCache.fetchedAt || null
        }
      }
    }
  }
}

export function registerReviewHandlers(orca: OrcaWorkerApi, deps: ReviewRegisterDeps): void {
  const requireTarget = async (input: Loc | undefined) => {
    const target = await deps.resolveTarget({
      sessionId: input?.sessionId,
      projectDir: input?.projectDir,
      workspaceId: input?.workspaceId,
      hostId: input?.hostId,
      hostKey: input?.hostKey
    })
    if (!target) fail('invalid_location', 'No workspace or project is active.')
    return target
  }

  const getReviewAuthor = async () => {
    try {
      const a = await orca.settings.get('reviewAuthor')
      return typeof a === 'string' && a.trim() ? a.trim() : 'Author'
    } catch {
      return 'Author'
    }
  }

  const postReviewChanged = (
    target: ResolvedTarget,
    reason?: 'local' | 'disk' | 'github' | 'migration' | 'healed' | 'agent'
  ) => {
    try {
      orca.panels.post('review.changed', {
        hostKey: hostKeyOf(target.workspace, target.transport),
        workspaceId: target.workspace?.id ?? null,
        projectDir: target.projectDir,
        ...(reason ? { reason } : {})
      })
    } catch {
      // ignore if no panel
    }
  }

  orca.panels.handle('review.load', async (input) => {
    const target = await requireTarget(input)
    let healedTriggered = false
    const state = await loadReviewState({
      projectDir: target.projectDir,
      transport: target.transport,
      workspace: target.workspace,
      onHealed: (paths) => {
        healedTriggered = true
        if (paths.length > 0 && orca.host.has('notifications.show')) {
          orca.host
            .call('notifications.show', {
              title: `Auto-merged review conflict in ${paths[0]}`,
              body: 'Stage it to finish your merge.'
            })
            .catch(() => {})
        }
      }
    })
    if (healedTriggered) {
      postReviewChanged(target, 'healed')
    }

    const ghCtx = await loadGithubOverlayContext(orca, target)
    return applyGithubCacheOverlay(state, ghCtx)
  })

  orca.panels.handle('review.save', async (input) => {
    const target = await requireTarget(input)
    const author = await getReviewAuthor()
    const res = await saveReviewState({
      projectDir: target.projectDir,
      transport: target.transport,
      workspace: target.workspace,
      state: input?.state as ReviewState,
      baseIds: Array.isArray(input?.baseIds) ? input.baseIds : undefined,
      author
    })
    postReviewChanged(target, 'local')
    return res
  })

  orca.panels.handle('review.apply', async (input) => {
    const target = await requireTarget(input)
    const ops = Array.isArray(input?.ops) ? (input.ops as ReviewOp[]) : []
    const author = await getReviewAuthor()
    const ghCtx = await loadGithubOverlayContext(orca, target)

    const knownGithubIds = new Set<string>()
    if (ghCtx?.ghCache) {
      for (const t of ghCtx.ghCache.threads) knownGithubIds.add(t.id)
      for (const s of ghCtx.ghCache.suggestions) knownGithubIds.add(s.id)
    }

    const result = await applyReviewOps({
      projectDir: target.projectDir,
      transport: target.transport,
      workspace: target.workspace,
      ops,
      ifRevision: typeof input?.ifRevision === 'string' ? input.ifRevision : undefined,
      author,
      knownGithubIds
    })

    // Route queued GitHub ops into the persistent GitHub outbox
    const pr = ghCtx?.status.github?.pr
    if (pr && result.queued.length > 0) {
      const ghThreads = new Map((ghCtx.ghCache?.threads ?? []).map((t) => [t.id, t]))
      const diskThreads = new Map(result.state.threads.map((t) => [t.id, t]))
      let enqueuedAny = false

      for (const q of result.queued) {
        const op = ops[q.index]
        if (!op) continue
        if (op.op === 'thread.reply') {
          const thread = ghThreads.get(op.threadId) ?? diskThreads.get(op.threadId)
          const rootCommentId = thread?.external?.rootCommentId
          if (rootCommentId) {
            const entry = await enqueueOutboxItem(orca, pr.host, pr.owner, pr.repo, pr.number, {
              kind: 'reply',
              state: 'pending',
              itemId: op.threadId,
              summary: `Reply on PR #${pr.number}`,
              payload: { rootCommentId, text: op.message.text }
            })
            q.opId = entry.opId
            enqueuedAny = true
          }
        } else if (op.op === 'thread.setStatus') {
          const thread = ghThreads.get(op.threadId) ?? diskThreads.get(op.threadId)
          const threadNodeId =
            thread?.external?.threadNodeId ||
            (op.threadId.startsWith('gh-') ? op.threadId.slice(3) : undefined)
          if (threadNodeId) {
            const entry = await enqueueOutboxItem(orca, pr.host, pr.owner, pr.repo, pr.number, {
              kind: op.status === 'resolved' ? 'resolve' : 'unresolve',
              state: 'pending',
              itemId: op.threadId,
              summary: `${op.status === 'resolved' ? 'Resolve' : 'Unresolve'} thread on PR #${pr.number}`,
              payload: { threadNodeId }
            })
            q.opId = entry.opId
            enqueuedAny = true
          }
        }
      }

      if (enqueuedAny) {
        try {
          const backend = createCollabBackend(target.projectDir, target.transport, target.workspace)
          const probe = await backend.probe()
          const ghPathSetting = String((await orca.settings.get('ghPath').catch(() => '')) || '')
          const runnerInfo = await resolveGhRunner({
            host: pr.host,
            ghPathSetting,
            backend,
            probeGhPath: probe.ghPath
          })
          if (runnerInfo.authed && runnerInfo.runner) {
            await flushOutbox({
              orca,
              backend,
              host: pr.host,
              owner: pr.owner,
              repo: pr.repo,
              prNumber: pr.number,
              headOid: pr.headRefOid,
              projectRelToTop: probe.projectRelToTop,
              viewerLogin: runnerInfo.login,
              runner: runnerInfo.runner,
              ghPath: runnerInfo.ghPath
            })
          }
        } catch {
          // Keep queued entries in outbox when offline or unauthenticated
        }
      }
    }

    result.state = applyGithubCacheOverlay(result.state, ghCtx)
    postReviewChanged(target, 'local')
    return result
  })

  orca.panels.handle('review.migrate', async (input) => {
    const target = await requireTarget(input)
    const author = await getReviewAuthor()
    const res = await migrateV1ToV2({
      projectDir: target.projectDir,
      transport: target.transport,
      workspace: target.workspace,
      dryRun: Boolean(input?.dryRun),
      author
    })
    if (!input?.dryRun && res.from === 'legacy') {
      postReviewChanged(target, 'migration')
    }
    return res
  })

  orca.panels.handle('review.setSharing', async (input) => {
    const target = await requireTarget(input)
    const sharing: ReviewSharing = input?.sharing === 'shared' ? 'shared' : 'private'
    const hKey = hostKeyOf(target.workspace, target.transport)
    await orca.storage.set(sharingStorageKey(hKey, target.projectDir), sharing)

    const backend = createCollabBackend(target.projectDir, target.transport, target.workspace)
    await backend.gitInfoExclude(sharing === 'private' ? 'add' : 'remove').catch(() => {})

    if (sharing === 'shared' && input?.gitattributes && backend.kind === 'local') {
      const realRoot = await fs.realpath(target.projectDir)
      const attrPath = path.join(realRoot, '.gitattributes')
      const existing = await fs.readFile(attrPath, 'utf8').catch(() => '')
      const rule = '/.lumen-review/** linguist-generated=true -diff'
      if (!existing.includes(rule)) {
        const next = existing ? `${existing.trimEnd()}\n${rule}\n` : `${rule}\n`
        await fs.writeFile(attrPath, next, 'utf8')
      }
    }

    invalidateCollabCache(hKey, target.projectDir)
    const status = await detectCollabStatus({
      orca,
      projectDir: target.projectDir,
      transport: target.transport,
      workspace: target.workspace,
      refresh: true
    })
    return status.review
  })

  orca.panels.handle('review.commit', async (input) => {
    const target = await requireTarget(input)
    const backend = createCollabBackend(target.projectDir, target.transport, target.workspace)
    const probe = await backend.probe()
    const count = probe.review.uncommitted || 1
    const msg =
      typeof input?.message === 'string' && input.message.trim()
        ? input.message.trim()
        : `review: ${count} comment update${count === 1 ? '' : 's'} (Lumen TeX)`
    if (msg.length > 200 || msg.includes('\0')) {
      fail('invalid_params', 'Commit message must be <= 200 chars without NUL.')
    }
    const res = await backend.gitCommitPaths(msg)
    invalidateCollabCache(hostKeyOf(target.workspace, target.transport), target.projectDir)
    await detectCollabStatus({
      orca,
      projectDir: target.projectDir,
      transport: target.transport,
      workspace: target.workspace,
      refresh: true
    })
    return {
      ok: res.ok,
      ...(res.commit ? { commit: res.commit } : {}),
      ...(res.stderr ? { message: res.stderr } : {})
    }
  })

  orca.panels.handle('review.importMarkup', async (input) => {
    if (!input?.sessionId) fail('invalid_params', 'sessionId is required')
    const target = await requireTarget({ sessionId: input.sessionId })
    let rel = input.file || 'main.tex'
    let text = ''
    if (deps.getActiveFile) {
      const active = await deps.getActiveFile(input.sessionId)
      if (active) {
        rel = input.file || active.rel
        text = active.text
      }
    }
    if (!text && deps.readProjectFile) {
      const f = await deps.readProjectFile(target, rel)
      if (f) {
        rel = f.rel
        text = f.text
      }
    }
    const parsed = parseLatexReviewMarkup(text, rel)
    const existing = await loadReviewState({
      projectDir: target.projectDir,
      transport: target.transport,
      workspace: target.workspace
    })
    const existingIds = new Set([
      ...existing.threads.map((t) => t.id),
      ...existing.suggestions.map((s) => s.id)
    ])

    const ops: ReviewOp[] = []
    let added = 0
    let unchanged = 0
    for (const t of parsed.threads) {
      if (existingIds.has(t.id)) unchanged += 1
      else {
        ops.push({ op: 'thread.create', thread: t })
        added += 1
      }
    }
    for (const s of parsed.suggestions) {
      if (existingIds.has(s.id)) unchanged += 1
      else {
        ops.push({ op: 'suggestion.create', suggestion: s })
        added += 1
      }
    }

    if (ops.length > 0) {
      const author = await getReviewAuthor()
      await applyReviewOps({
        projectDir: target.projectDir,
        transport: target.transport,
        workspace: target.workspace,
        ops,
        author
      })
      postReviewChanged(target, 'local')
    }

    return { threads: parsed.threads, suggestions: parsed.suggestions, added, unchanged }
  })

  orca.panels.handle('review.exportMarkup', async (input) => {
    if (!input?.sessionId) fail('invalid_params', 'sessionId is required')
    const target = await requireTarget({ sessionId: input.sessionId })
    const state = await loadReviewState({
      projectDir: target.projectDir,
      transport: target.transport,
      workspace: target.workspace
    })
    const ids = Array.isArray(input.ids) ? input.ids : []
    const idSet = new Set(ids)

    const neededRels = new Set<string>(['main.tex'])
    for (const t of state.threads) if (idSet.has(t.id)) neededRels.add(t.anchor.file)
    for (const s of state.suggestions) if (idSet.has(s.id)) neededRels.add(s.anchor.file)

    let files: Array<{ rel: string; text: string; sha256: string }> = []
    if (deps.getSessionFiles) {
      files = await deps.getSessionFiles(input.sessionId)
    } else if (deps.readProjectFile) {
      for (const rel of neededRels) {
        const f = await deps.readProjectFile(target, rel).catch(() => null)
        if (f) files.push(f)
      }
    } else {
      for (const rel of neededRels) {
        const full = path.join(target.projectDir, rel)
        const text = await fs.readFile(full, 'utf8').catch(() => null)
        if (text !== null) {
          files.push({ rel, text, sha256: createHash('sha256').update(text, 'utf8').digest('hex') })
        }
      }
    }

    const result = exportLatexReviewMarkup({
      files,
      threads: state.threads,
      suggestions: state.suggestions,
      ids,
      style: input.style === 'review-comment' ? 'review-comment' : 'changes',
      ensurePackage: input.ensurePackage !== false
    })

    if (Buffer.byteLength(JSON.stringify(result), 'utf8') > MAX_EXPORT_RESPONSE_BYTES) {
      fail('too_large', 'Exported markup exceeds 1 MiB RPC response limit; export fewer files at once.')
    }

    return result
  })
}
