// Registers all collab.* and gh.* panel RPC handlers on OrcaWorkerApi.
import { execFile } from 'node:child_process'
import * as fs from 'node:fs/promises'
import * as path from 'node:path'
import type { OrcaWorkerApi } from 'orca/worker'
import type { CollabStatus, GithubPrRef, Loc } from '../../src/protocol'
import type { ResolvedTarget } from '../files'
import { readSecretSafe, SECRET_GIT_TOKEN } from '../review/overleaf'
import { loadReviewTreeDetailed, serializeRecordV2 } from '../review/store-v2'
import { redactUrl } from './classify'
import { createCollabBackend, normalizeRemoteUrlOrOverleafId, validateRemoteName } from './backend'
import {
  detectCollabStatus,
  hostKeyOf,
  invalidateCollabCache,
  overrideStorageKey
} from './detect'
import { resolveGhRunner, runGh } from './gh/cli'
import {
  enqueueOutboxItem,
  flushOutbox,
  mutateOutbox,
  publishItemsToPr,
  readOutbox,
  toPublicOutboxEntries,
  type PublishInputItem
} from './gh/outbox'
import { createReviewPr, listPrs, validatePrNumber, writeStoredPrLink } from './gh/pr'
import { readCachedPrThreads, syncPrThreads } from './gh/threads'
import { redact } from './redact'
import { collabIgnoreGet, collabIgnoreSave, collabIgnoreUntrack } from './ignore'
import {
  collabCommitFiles,
  collabFetch,
  collabMergePreview,
  collabPull,
  collabPush,
  collabPushPreflight,
  collabResolveMerge
} from './sync'

export interface CollabRegisterDeps {
  resolveTarget(input: Loc): Promise<ResolvedTarget | null>
  getOverlays?(
    loc: string | { hostKey?: string; workspaceId?: string | null; projectDir: string }
  ): Map<string, string> | undefined
  readWorkingFile?(target: ResolvedTarget, rel: string): Promise<string | null>
}

function runGitBounded(
  cwd: string,
  args: string[],
  { stdinText, timeoutMs = 10_000 }: { stdinText?: string; timeoutMs?: number } = {}
): Promise<string | null> {
  return new Promise((resolve) => {
    const child = execFile(
      'git',
      ['-C', cwd, ...args],
      {
        cwd,
        timeout: timeoutMs,
        maxBuffer: 64 * 1024,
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
        else resolve(String(stdout ?? '').trim() || null)
      }
    )
    if (stdinText !== undefined && child.stdin) {
      child.stdin.on('error', () => {})
      child.stdin.end(stdinText)
    }
  })
}

function fail(code: string, message: string): never {
  throw Object.assign(new Error(`${code}: ${message}`), { code })
}

async function resolveGhContext(
  orca: OrcaWorkerApi,
  target: ResolvedTarget
): Promise<{
  status: CollabStatus
  host: string
  owner: string
  repo: string
  runner: 'local' | 'remote'
  ghPath: string | null
  login: string | null
  projectRelToTop: string
  backend: ReturnType<typeof createCollabBackend>
}> {
  const backend = createCollabBackend(target.projectDir, target.transport, target.workspace)
  const probe = await backend.probe()
  const status = await detectCollabStatus({
    orca,
    projectDir: target.projectDir,
    transport: target.transport,
    workspace: target.workspace,
    emit: false
  })
  const ghRemote = status.remotes.find((r) => r.kind === 'github' || r.kind === 'ghe')
  if (!ghRemote || !ghRemote.owner || !ghRemote.repo) {
    fail('invalid_params', 'No GitHub remote found in this repository.')
  }
  const host = ghRemote.host || 'github.com'
  const ghPathSetting = String((await orca.settings.get('ghPath').catch(() => '')) || '')
  const runnerInfo = await resolveGhRunner({
    host,
    ghPathSetting,
    backend,
    probeGhPath: probe.ghPath
  })
  if (!runnerInfo.ghFound || !runnerInfo.authed || !runnerInfo.runner) {
    fail('action_failed', !runnerInfo.ghFound ? 'gh CLI not found' : `gh not authenticated for ${host}`)
  }
  return {
    status,
    host,
    owner: ghRemote.owner,
    repo: ghRemote.repo,
    runner: runnerInfo.runner,
    ghPath: runnerInfo.ghPath,
    login: runnerInfo.login,
    projectRelToTop: probe.projectRelToTop,
    backend
  }
}

export function registerCollabHandlers(orca: OrcaWorkerApi, deps: CollabRegisterDeps): void {
  const requireTarget = async (input: Loc | undefined) => {
    const target = await deps.resolveTarget({
      sessionId: input?.sessionId,
      projectDir: input?.projectDir,
      workspaceId: input?.workspaceId,
      hostId: input?.hostId,
      hostKey: input?.hostKey
    })
    if (!target) fail('invalid_params', 'No workspace or project is active.')
    return target
  }

  orca.panels.handle('collab.detect', async (input) => {
    const target = await requireTarget(input)
    return detectCollabStatus({
      orca,
      projectDir: target.projectDir,
      transport: target.transport,
      workspace: target.workspace,
      refresh: Boolean(input?.refresh)
    })
  })

  orca.panels.handle('collab.setOverride', async (input) => {
    const target = await requireTarget(input)
    const ov = input?.override
    if (ov !== 'auto' && ov !== 'personal' && ov !== 'overleaf' && ov !== 'shared') {
      fail('invalid_params', 'Invalid collaboration tier override.')
    }
    const hKey = hostKeyOf(target.workspace, target.transport)
    await orca.storage.set(overrideStorageKey(hKey, target.projectDir), ov)
    invalidateCollabCache(hKey, target.projectDir)
    return detectCollabStatus({
      orca,
      projectDir: target.projectDir,
      transport: target.transport,
      workspace: target.workspace,
      refresh: true
    })
  })

  orca.panels.handle('collab.addRemote', async (input) => {
    const target = await requireTarget(input)
    const name = validateRemoteName(input?.name)
    const cleanUrl = normalizeRemoteUrlOrOverleafId(input?.urlOrId)
    const backend = createCollabBackend(target.projectDir, target.transport, target.workspace)
    let probe = await backend.probe()
    if (!probe.isGitRepo) {
      if (input?.initGit === true && backend.gitInit) {
        const initRes = await backend.gitInit()
        if (!initRes.ok) {
          fail('action_failed', initRes.stderr || 'Failed to initialize Git repository.')
        }
        probe = await backend.probe()
      }
      if (!probe.isGitRepo) {
        fail('action_failed', 'Project is not a Git repository.')
      }
    }
    if (!backend.gitAddOrSetRemote) {
      fail('action_failed', 'Adding Git remotes is not supported on this backend.')
    }
    const res = await backend.gitAddOrSetRemote(name, cleanUrl)
    const hKey = hostKeyOf(target.workspace, target.transport)
    invalidateCollabCache(hKey, target.projectDir)
    const status = await detectCollabStatus({
      orca,
      projectDir: target.projectDir,
      transport: target.transport,
      workspace: target.workspace,
      refresh: true
    })
    return {
      ok: res.ok,
      ...(res.ok ? { remoteUrl: res.remoteUrl ?? cleanUrl } : {}),
      ...(res.stderr ? { message: res.stderr } : {}),
      status
    }
  })

  orca.panels.handle('collab.verifyOverleafToken', async (input) => {
    const target = await requireTarget(input)
    const token = await readSecretSafe(orca, SECRET_GIT_TOKEN)
    if (!token) {
      return { ok: false, message: 'No overleaf_git_token found in Orca secrets.' }
    }
    const status = await detectCollabStatus({
      orca,
      projectDir: target.projectDir,
      transport: target.transport,
      workspace: target.workspace,
      emit: false
    })
    const remote = status.overleaf?.remoteName || status.remotes.find((r) => r.kind === 'overleaf')?.name
    if (!remote) {
      return { ok: false, message: 'No Overleaf git remote configured.' }
    }
    const backend = createCollabBackend(target.projectDir, target.transport, target.workspace)
    const res = await backend.gitSync({
      action: 'ls_remote',
      remote,
      branch: status.branch || 'master',
      credential: { kind: 'askpass-token', token }
    })
    if (!res.ok) {
      const msg = /401|403|Authentication failed/i.test(res.stderr ?? '')
        ? 'Invalid Overleaf Git token (401/403).'
        : redact(res.stderr || 'Failed to verify Overleaf Git token.', [token])
      return { ok: false, message: msg }
    }
    invalidateCollabCache(hostKeyOf(target.workspace, target.transport), target.projectDir)
    await detectCollabStatus({
      orca,
      projectDir: target.projectDir,
      transport: target.transport,
      workspace: target.workspace,
      refresh: true
    })
    return { ok: true }
  })

  orca.panels.handle('collab.moveEmbeddedCredential', async (input) => {
    const target = await requireTarget(input)
    const remote = validateRemoteName(input?.remote)
    const backend = createCollabBackend(target.projectDir, target.transport, target.workspace)
    const probe = await backend.probe()
    const rem = probe.remotes.find((r) => r.name === remote)
    if (!rem) return { ok: false, message: `Remote "${remote}" not found.` }
    const { displayUrl } = redactUrl(rem.fetchUrl)
    if (!backend.gitSetRemoteUrl) {
      return { ok: false, message: `Run: git remote set-url ${remote} ${displayUrl}` }
    }
    const res = await backend.gitSetRemoteUrl(remote, displayUrl)
    invalidateCollabCache(hostKeyOf(target.workspace, target.transport), target.projectDir)
    await detectCollabStatus({
      orca,
      projectDir: target.projectDir,
      transport: target.transport,
      workspace: target.workspace,
      refresh: true
    })
    return { ok: res.ok, ...(res.stderr ? { message: res.stderr } : {}) }
  })

  orca.panels.handle('collab.fetch', async (input) => {
    const target = await requireTarget(input)
    return collabFetch({
      orca,
      projectDir: target.projectDir,
      transport: target.transport,
      workspace: target.workspace
    })
  })

  orca.panels.handle('collab.pull', async (input) => {
    const target = await requireTarget(input)
    const mode =
      input?.mode === 'merge' || input?.mode === 'theirs' || input?.mode === 'ours' ? input.mode : 'ff-only'
    return collabPull({
      orca,
      projectDir: target.projectDir,
      transport: target.transport,
      workspace: target.workspace,
      mode,
      discardDirtyOverlap: Boolean(input?.discardDirtyOverlap)
    })
  })

  orca.panels.handle('collab.mergePreview', async (input) => {
    const target = await requireTarget(input)
    return collabMergePreview({
      orca,
      projectDir: target.projectDir,
      transport: target.transport,
      workspace: target.workspace
    })
  })

  orca.panels.handle('collab.resolveMerge', async (input) => {
    const target = await requireTarget(input)
    const action = input?.action === 'abort' ? 'abort' : 'complete'
    return collabResolveMerge({
      orca,
      projectDir: target.projectDir,
      transport: target.transport,
      workspace: target.workspace,
      action,
      resolutions: Array.isArray(input?.resolutions) ? input.resolutions : undefined
    })
  })

  orca.panels.handle('collab.pushPreflight', async (input) => {
    const target = await requireTarget(input)
    return collabPushPreflight({
      orca,
      projectDir: target.projectDir,
      transport: target.transport,
      workspace: target.workspace
    })
  })

  orca.panels.handle('collab.push', async (input) => {
    const target = await requireTarget(input)
    if (typeof input?.preflightId !== 'string' || !input.preflightId) {
      fail('invalid_params', 'preflightId is required')
    }
    return collabPush({
      orca,
      projectDir: target.projectDir,
      transport: target.transport,
      workspace: target.workspace,
      preflightId: input.preflightId,
      acknowledgeRisk: Boolean(input.acknowledgeRisk)
    })
  })

  orca.panels.handle('collab.commitFiles', async (input) => {
    const target = await requireTarget(input)
    if (!Array.isArray(input?.paths) || typeof input?.message !== 'string') {
      fail('invalid_params', 'paths[] and message are required')
    }
    return collabCommitFiles({
      orca,
      projectDir: target.projectDir,
      transport: target.transport,
      workspace: target.workspace,
      paths: input.paths.filter((p): p is string => typeof p === 'string'),
      message: input.message
    })
  })

  orca.panels.handle('collab.ignoreGet', async (input) => {
    const target = await requireTarget(input)
    return collabIgnoreGet({
      orca,
      projectDir: target.projectDir,
      transport: target.transport,
      workspace: target.workspace
    })
  })

  orca.panels.handle('collab.ignoreSave', async (input) => {
    const target = await requireTarget(input)
    const scope =
      input?.scope === 'gitignore' || input?.scope === 'local' || input?.scope === 'overleaf'
        ? input.scope
        : fail('invalid_params', 'Invalid ignore scope')
    return collabIgnoreSave({
      orca,
      projectDir: target.projectDir,
      transport: target.transport,
      workspace: target.workspace,
      scope,
      enabledPresetIds: Array.isArray(input?.enabledPresetIds)
        ? input.enabledPresetIds.filter((s): s is string => typeof s === 'string')
        : [],
      customPatterns: Array.isArray(input?.customPatterns)
        ? input.customPatterns.filter((s): s is string => typeof s === 'string')
        : []
    })
  })

  orca.panels.handle('collab.ignoreUntrack', async (input) => {
    const target = await requireTarget(input)
    if (!Array.isArray(input?.paths)) {
      fail('invalid_params', 'paths[] is required')
    }
    return collabIgnoreUntrack({
      orca,
      projectDir: target.projectDir,
      transport: target.transport,
      workspace: target.workspace,
      paths: input.paths.filter((p): p is string => typeof p === 'string')
    })
  })

  // ------------------------------------------------------------------ GitHub PR sync

  orca.panels.handle('gh.listPrs', async (input) => {
    const target = await requireTarget(input)
    const ctx = await resolveGhContext(orca, target)
    const prs = await listPrs({
      host: ctx.host,
      owner: ctx.owner,
      repo: ctx.repo,
      state: input?.state === 'all' ? 'all' : 'open',
      mine: Boolean(input?.mine),
      viewerLogin: ctx.login,
      runner: ctx.runner,
      ghPath: ctx.ghPath,
      backend: ctx.backend
    })
    return { prs }
  })

  orca.panels.handle('gh.linkPr', async (input) => {
    const target = await requireTarget(input)
    const ctx = await resolveGhContext(orca, target)
    const hKey = hostKeyOf(target.workspace, target.transport)
    if (input?.number === null) {
      await writeStoredPrLink(orca, hKey, target.projectDir, ctx.status.branch, null)
    } else {
      const prNum = validatePrNumber(input?.number)
      await writeStoredPrLink(orca, hKey, target.projectDir, ctx.status.branch, {
        host: ctx.host,
        owner: ctx.owner,
        repo: ctx.repo,
        pr: prNum
      })
    }
    invalidateCollabCache(hKey, target.projectDir)
    return detectCollabStatus({
      orca,
      projectDir: target.projectDir,
      transport: target.transport,
      workspace: target.workspace,
      refresh: true
    })
  })

  orca.panels.handle('gh.createPr', async (input) => {
    const target = await requireTarget(input)
    const ctx = await resolveGhContext(orca, target)
    if (!ctx.status.branch) {
      return { ok: false, message: 'Cannot create a PR from a detached HEAD.' }
    }
    let baseBranch = input?.base
    if (input?.mode === 'whole-document' && ctx.backend.kind === 'local') {
      // Whole-document review PR: orphan empty-tree base branch
      const dateSlug = new Date().toISOString().slice(0, 10)
      const orphanBase = `review-base/${dateSlug}`
      const remoteName = ctx.status.sync?.remote || 'origin'
      const realRoot = await fs.realpath(target.projectDir)
      const emptyTree = await runGitBounded(realRoot, ['hash-object', '-t', 'tree', '--stdin'], { stdinText: '' })
      if (emptyTree) {
        const commitSha = await runGitBounded(realRoot, ['commit-tree', emptyTree, '-m', 'Lumen TeX review base'])
        if (commitSha) {
          await ctx.backend.gitSync({
            action: 'push',
            remote: remoteName,
            branch: commitSha,
            targetBranch: orphanBase
          }).catch(() => {})
          baseBranch = orphanBase
        }
      }
    }

    const res = await createReviewPr({
      host: ctx.host,
      owner: ctx.owner,
      repo: ctx.repo,
      branch: ctx.status.branch,
      title: String(input?.title ?? ''),
      base: baseBranch,
      draft: input?.draft !== false,
      runner: ctx.runner,
      ghPath: ctx.ghPath,
      backend: ctx.backend
    })

    if (res.ok && res.pr) {
      const hKey = hostKeyOf(target.workspace, target.transport)
      await writeStoredPrLink(orca, hKey, target.projectDir, ctx.status.branch, {
        host: ctx.host,
        owner: ctx.owner,
        repo: ctx.repo,
        pr: res.pr.number
      })
      invalidateCollabCache(hKey, target.projectDir)
    }
    return res
  })

  orca.panels.handle('gh.sync', async (input) => {
    const target = await requireTarget(input)
    const ctx = await resolveGhContext(orca, target)
    const pr = ctx.status.github?.pr
    if (!pr) {
      return { ok: false, changed: false, stale: true, fetchedAt: null, message: 'No PR linked to this branch.' }
    }
    const hKey = hostKeyOf(target.workspace, target.transport)
    const overlays = deps.getOverlays?.({
      hostKey: hKey,
      workspaceId: target.workspace?.id ?? null,
      projectDir: target.projectDir
    })
    const syncRes = await syncPrThreads({
      orca,
      backend: ctx.backend,
      host: ctx.host,
      owner: ctx.owner,
      repo: ctx.repo,
      prNumber: pr.number,
      projectRelToTop: ctx.projectRelToTop,
      viewerLogin: ctx.login,
      runner: ctx.runner,
      ghPath: ctx.ghPath,
      overlays,
      readWorkingFile: deps.readWorkingFile
        ? (rel) => deps.readWorkingFile!(target, rel)
        : async (rel) => fs.readFile(path.join(target.projectDir, rel), 'utf8').catch(() => null),
      force: Boolean(input?.force)
    })

    if (syncRes.ok) {
      await flushOutbox({
        orca,
        backend: ctx.backend,
        host: ctx.host,
        owner: ctx.owner,
        repo: ctx.repo,
        prNumber: pr.number,
        headOid: syncRes.headOid,
        projectRelToTop: ctx.projectRelToTop,
        viewerLogin: ctx.login,
        runner: ctx.runner,
        ghPath: ctx.ghPath
      })
    }

    if (syncRes.changed) {
      try {
        orca.panels.post('review.changed', {
          hostKey: hKey,
          workspaceId: target.workspace?.id ?? null,
          projectDir: target.projectDir,
          reason: 'github'
        })
      } catch {
        // ignore
      }
    }

    return {
      ok: syncRes.ok,
      changed: syncRes.changed,
      stale: syncRes.stale,
      fetchedAt: syncRes.fetchedAt,
      ...(syncRes.message ? { message: syncRes.message } : {})
    }
  })

  orca.panels.handle('gh.publish', async (input) => {
    const target = await requireTarget(input)
    const ctx = await resolveGhContext(orca, target)
    const pr = ctx.status.github?.pr
    if (!pr) fail('invalid_params', 'No PR linked to this branch.')
    const itemIds = Array.isArray(input?.itemIds) ? input.itemIds : []
    const loaded = await loadReviewTreeDetailed({
      projectDir: target.projectDir,
      transport: target.transport,
      workspace: target.workspace,
      backend: ctx.backend
    })

    const publishItems: PublishInputItem[] = []
    for (const id of itemIds) {
      const t = loaded.state.threads.find((th) => th.id === id)
      if (t) {
        publishItems.push({ kind: 'thread', thread: t })
        continue
      }
      const s = loaded.state.suggestions.find((sg) => sg.id === id)
      if (s) publishItems.push({ kind: 'suggestion', suggestion: s })
    }

    const res = await publishItemsToPr({
      orca,
      backend: ctx.backend,
      host: ctx.host,
      owner: ctx.owner,
      repo: ctx.repo,
      prNumber: pr.number,
      headOid: pr.headRefOid,
      projectRelToTop: ctx.projectRelToTop,
      items: publishItems,
      mode: input?.mode === 'individual' ? 'individual' : 'review',
      allowDowngrade: input?.allowDowngrade !== false,
      runner: ctx.runner,
      ghPath: ctx.ghPath
    })

    // Freeze published native items with home = github on disk
    const writes: Array<{ rel: string; text: string }> = []
    for (const r of res.results) {
      if (!r.linkedHome) continue
      const tRec = loaded.threadRecords.get(r.itemId)
      if (tRec) {
        tRec.record.home = r.linkedHome
        writes.push({ rel: tRec.rel, text: serializeRecordV2(tRec.record) })
      }
      const sRec = loaded.suggestionRecords.get(r.itemId)
      if (sRec) {
        sRec.record.home = r.linkedHome
        writes.push({ rel: sRec.rel, text: serializeRecordV2(sRec.record) })
      }
    }
    if (writes.length > 0) {
      await ctx.backend.writeReviewTree({ writes, deletes: [] })
    }

    return { results: res.results.map(({ linkedHome: _ignore, ...rest }) => rest) }
  })

  orca.panels.handle('gh.reply', async (input) => {
    const target = await requireTarget(input)
    const ctx = await resolveGhContext(orca, target)
    const pr = ctx.status.github?.pr
    if (!pr) fail('invalid_params', 'No PR linked to this branch.')
    const text = String(input?.text ?? '').trim()
    if (!text) fail('invalid_params', 'Reply text is required.')
    const cached = await readCachedPrThreads(orca, ctx.host, ctx.owner, ctx.repo, pr.number)
    const thread = cached?.threads.find((t) => t.id === input?.threadId || t.external?.threadNodeId === input?.threadId)
    const rootCommentId = thread?.external?.rootCommentId
    if (!rootCommentId) fail('invalid_params', 'GitHub root comment ID not found for thread.')

    const item = await enqueueOutboxItem(orca, ctx.host, ctx.owner, ctx.repo, pr.number, {
      kind: 'reply',
      state: 'pending',
      itemId: thread?.id ?? input.threadId,
      summary: `Reply on PR #${pr.number}`,
      payload: { rootCommentId, text }
    })
    await flushOutbox({
      orca,
      backend: ctx.backend,
      host: ctx.host,
      owner: ctx.owner,
      repo: ctx.repo,
      prNumber: pr.number,
      headOid: pr.headRefOid,
      projectRelToTop: ctx.projectRelToTop,
      viewerLogin: ctx.login,
      runner: ctx.runner,
      ghPath: ctx.ghPath
    })
    return { queued: true, opId: item.opId }
  })

  orca.panels.handle('gh.setResolved', async (input) => {
    const target = await requireTarget(input)
    const ctx = await resolveGhContext(orca, target)
    const pr = ctx.status.github?.pr
    if (!pr) fail('invalid_params', 'No PR linked to this branch.')
    const cached = await readCachedPrThreads(orca, ctx.host, ctx.owner, ctx.repo, pr.number)
    const thread = cached?.threads.find((t) => t.id === input?.threadId || t.external?.threadNodeId === input?.threadId)
    const threadNodeId = thread?.external?.threadNodeId || (input?.threadId?.startsWith('gh-') ? input.threadId.slice(3) : input?.threadId)
    if (!threadNodeId) fail('invalid_params', 'GitHub thread node ID not found.')

    const resolved = Boolean(input?.resolved)
    const item = await enqueueOutboxItem(orca, ctx.host, ctx.owner, ctx.repo, pr.number, {
      kind: resolved ? 'resolve' : 'unresolve',
      state: 'pending',
      itemId: thread?.id ?? input.threadId,
      summary: `${resolved ? 'Resolve' : 'Unresolve'} thread on PR #${pr.number}`,
      payload: { threadNodeId }
    })
    await flushOutbox({
      orca,
      backend: ctx.backend,
      host: ctx.host,
      owner: ctx.owner,
      repo: ctx.repo,
      prNumber: pr.number,
      headOid: pr.headRefOid,
      projectRelToTop: ctx.projectRelToTop,
      viewerLogin: ctx.login,
      runner: ctx.runner,
      ghPath: ctx.ghPath
    })
    return { queued: true, opId: item.opId }
  })

  orca.panels.handle('gh.outbox', async (input) => {
    const target = await requireTarget(input)
    const ctx = await resolveGhContext(orca, target)
    const pr = ctx.status.github?.pr
    if (!pr) return { entries: [] }
    const entries = await readOutbox(orca, ctx.host, ctx.owner, ctx.repo, pr.number)
    return { entries: toPublicOutboxEntries(entries) }
  })

  orca.panels.handle('gh.outboxAction', async (input) => {
    const target = await requireTarget(input)
    const ctx = await resolveGhContext(orca, target)
    const pr = ctx.status.github?.pr
    if (!pr) return { entries: [] }
    if (input?.action === 'discard') {
      const entries = await mutateOutbox(orca, ctx.host, ctx.owner, ctx.repo, pr.number, (list) => {
        const next = input.opId === 'all' ? [] : list.filter((e) => e.opId !== input.opId)
        return { entries: next, result: toPublicOutboxEntries(next) }
      })
      return { entries }
    }
    if (input?.action === 'retry') {
      await mutateOutbox(orca, ctx.host, ctx.owner, ctx.repo, pr.number, (list) => {
        for (const e of list) {
          if (input.opId === 'all' || e.opId === input.opId) {
            e.state = 'pending'
            e.nextAttemptAt = 0
          }
        }
        return { entries: list, result: undefined }
      })
      return {
        entries: (
          await flushOutbox({
            orca,
            backend: ctx.backend,
            host: ctx.host,
            owner: ctx.owner,
            repo: ctx.repo,
            prNumber: pr.number,
            headOid: pr.headRefOid,
            projectRelToTop: ctx.projectRelToTop,
            viewerLogin: ctx.login,
            runner: ctx.runner,
            ghPath: ctx.ghPath
          })
        ).entries
      }
    }
    const entries = await readOutbox(orca, ctx.host, ctx.owner, ctx.repo, pr.number)
    return { entries: toPublicOutboxEntries(entries) }
  })
}
