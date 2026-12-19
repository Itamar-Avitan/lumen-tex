// Collaboration tier auto-detection, precedence matrix, readiness state machine, caching, and setup steps.
import { createHash } from 'node:crypto'
import type { OrcaWorkerApi } from 'orca/worker'
import type {
  CollabReadiness,
  CollabSetupStep,
  CollabStatus,
  CollabTier,
  CollabTierOverride,
  GithubLinkStatus,
  GithubPrRef,
  GitRemoteInfo,
  ReviewSharing,
  SharedProvider,
  SyncCounts
} from '../../src/protocol'
import { getSecretsProtection, readSecretSafe, SECRET_GIT_TOKEN } from '../review/overleaf'
import type { CompileTransport, WorkspaceEntry } from '../transport/index'
import { createCollabBackend, type CollabProbe } from './backend'
import { classifyRemote } from './classify'
import { computeOverleafExcludedTrackedFiles } from './ignore'
import { getGhRateLimit, resolveGhRunner } from './gh/cli'
import { readOutbox } from './gh/outbox'
import { detectPrForBranch, fetchPrByNumber, readStoredPrLink, writeStoredPrLink } from './gh/pr'
import { readCachedPrThreads } from './gh/threads'

export interface ClassificationOutput {
  detected: CollabTier
  effective: CollabTier
  provider: SharedProvider | null
  capabilities: CollabStatus['capabilities']
  reason: string
  remotes: GitRemoteInfo[]
  primaryRemote: GitRemoteInfo | null
  overleafRemote: GitRemoteInfo | null
  overleafProjectId: string | null
  githubRemote: GitRemoteInfo | null
}

function remoteKindToProvider(kind: GitRemoteInfo['kind']): SharedProvider | null {
  if (kind === 'github' || kind === 'ghe' || kind === 'gitlab' || kind === 'bitbucket') return kind
  if (kind === 'generic-network') return 'generic'
  return null
}

function isSharedKind(kind: GitRemoteInfo['kind']): boolean {
  return (
    kind === 'github' ||
    kind === 'ghe' ||
    kind === 'gitlab' ||
    kind === 'bitbucket' ||
    kind === 'generic-network'
  )
}

function parseOverleafSyncProjectId(syncFile: string | null): string | null {
  if (!syncFile) return null
  try {
    const parsed = JSON.parse(syncFile) as Record<string, unknown>
    const cand = parsed.projectId ?? parsed.id
    if (typeof cand === 'string' && /^([0-9a-f]{24}|[A-Za-z0-9_-]{4,64})$/i.test(cand.trim())) {
      return cand.trim()
    }
  } catch {
    const trimmed = syncFile.trim()
    if (/^([0-9a-f]{24}|[A-Za-z0-9_-]{4,64})$/i.test(trimmed)) return trimmed
  }
  return null
}

export function evaluateCollabClassification(
  probe: CollabProbe,
  opts: {
    override?: CollabTierOverride
    gheHosts?: string[]
    githubSync?: boolean
  } = {}
): ClassificationOutput {
  const override: CollabTierOverride = opts.override ?? 'auto'
  const upstreamRemoteName = probe.upstream?.remote ?? null

  const remotes: GitRemoteInfo[] = probe.remotes.map((r) => {
    const info = classifyRemote(r.name, r.fetchUrl, {
      isUpstream: r.name === upstreamRemoteName,
      gheHosts: opts.gheHosts,
      sshAliases: probe.sshAliases
    })
    return r.hadEmbeddedCredential ? { ...info, hadEmbeddedCredential: true } : info
  })

  const upstreamRemote = remotes.find((r) => r.isUpstream) ?? null
  const networkRemotes = remotes.filter((r) => r.kind !== 'local-path')
  const sharedRemotes = remotes.filter((r) => isSharedKind(r.kind))
  const overleafRemote =
    (upstreamRemote?.kind === 'overleaf' ? upstreamRemote : null) ??
    remotes.find((r) => r.kind === 'overleaf') ??
    null
  const overleafSyncId = parseOverleafSyncProjectId(probe.overleafSyncFile)
  const overleafProjectId = overleafRemote?.overleafProjectId ?? overleafSyncId
  const githubRemote = remotes.find((r) => r.kind === 'github' || r.kind === 'ghe') ?? null
  const preferredSharedRemote =
    (upstreamRemote && isSharedKind(upstreamRemote.kind) ? upstreamRemote : null) ??
    sharedRemotes.find((r) => r.name === 'origin') ??
    githubRemote ??
    sharedRemotes[0] ??
    null

  let detected: CollabTier = 'personal'
  let provider: SharedProvider | null = null
  let primaryRemote: GitRemoteInfo | null = null
  let reason = 'No network Git remotes detected'

  if (!probe.isGitRepo || (networkRemotes.length === 0 && !overleafSyncId)) {
    detected = 'personal'
    reason = probe.isGitRepo ? 'Local Git repository with no network remotes' : 'Local project folder'
  } else if (upstreamRemote && upstreamRemote.kind === 'overleaf') {
    detected = 'overleaf'
    primaryRemote = upstreamRemote
    reason = `${upstreamRemote.name} → ${upstreamRemote.displayUrl} (upstream of ${probe.branch ?? 'HEAD'})`
  } else if (upstreamRemote && isSharedKind(upstreamRemote.kind)) {
    detected = 'shared'
    provider = remoteKindToProvider(upstreamRemote.kind)
    primaryRemote = upstreamRemote
    reason = `${upstreamRemote.name} → ${upstreamRemote.displayUrl} (upstream of ${probe.branch ?? 'HEAD'})`
  } else if (overleafRemote || overleafSyncId) {
    detected = 'overleaf'
    primaryRemote = overleafRemote
    reason = overleafRemote
      ? `${overleafRemote.name} → ${overleafRemote.displayUrl}`
      : 'Overleaf project metadata (.overleaf-sync)'
  } else if (preferredSharedRemote) {
    detected = 'shared'
    primaryRemote = preferredSharedRemote
    provider = remoteKindToProvider(primaryRemote.kind)
    reason = `${primaryRemote.name} → ${primaryRemote.displayUrl}`
  }

  const effective: CollabTier = override !== 'auto' ? override : detected
  if (override !== 'auto') {
    if (effective === 'overleaf') {
      primaryRemote = overleafRemote
      provider = null
      reason = overleafRemote
        ? `${overleafRemote.name} → ${overleafRemote.displayUrl}${overleafRemote.isUpstream ? ` (upstream of ${probe.branch ?? 'HEAD'})` : ''}`
        : overleafSyncId
          ? 'Overleaf project metadata (.overleaf-sync)'
          : 'No Overleaf Git remote configured'
    } else if (effective === 'shared') {
      primaryRemote = preferredSharedRemote
      provider = primaryRemote
        ? remoteKindToProvider(primaryRemote.kind)
        : githubRemote
          ? remoteKindToProvider(githubRemote.kind)
          : 'generic'
      reason = primaryRemote
        ? `${primaryRemote.name} → ${primaryRemote.displayUrl}${primaryRemote.isUpstream ? ` (upstream of ${probe.branch ?? 'HEAD'})` : ''}`
        : 'No Git remote configured'
    } else {
      primaryRemote = null
      provider = null
      reason = probe.isGitRepo ? 'Local Git repository' : 'Local project folder'
    }
  } else if (effective !== 'shared') {
    provider = null
  }

  const caps = new Set<CollabStatus['capabilities'][number]>()
  if (probe.isGitRepo) caps.add('commit-review')
  if (effective === 'overleaf' || overleafRemote || overleafProjectId) {
    caps.add('overleaf-bridge')
  }
  if (effective === 'overleaf' && primaryRemote) {
    caps.add('sync')
    caps.add('push-preflight')
  }
  if (effective === 'shared') {
    if (primaryRemote) {
      caps.add('sync')
      caps.add('push-preflight')
    }
    if ((provider === 'github' || provider === 'ghe') && opts.githubSync !== false) {
      caps.add('pr-sync')
    }
  }

  return {
    detected,
    effective,
    provider,
    capabilities: [...caps],
    reason: override !== 'auto' ? `${reason} (overridden to ${override})` : reason,
    remotes,
    primaryRemote,
    overleafRemote,
    overleafProjectId,
    githubRemote
  }
}

export function overrideStorageKey(hostKey: string, projectDir: string): string {
  return `collab.override:${hostKey}:${projectDir}`
}

export function sharingStorageKey(hostKey: string, projectDir: string): string {
  return `collab.sharing:${hostKey}:${projectDir}`
}

export function hostKeyOf(workspace?: WorkspaceEntry | null, transport?: CompileTransport): string {
  if (transport?.kind === 'local' || !workspace?.hostId || workspace.hostId === 'local') return 'local'
  return workspace.hostId
}

interface ProbeCacheEntry {
  probe: CollabProbe
  status: CollabStatus
  gitConfigMtimeMs: number | null
  head: string | null
  checkedAt: number
}

const MAX_COLLAB_CACHE_ENTRIES = 256
const probeCache = new Map<string, ProbeCacheEntry>()
const lastEmittedHash = new Map<string, string>()

function lruGet<K, V>(map: Map<K, V>, key: K): V | undefined {
  const val = map.get(key)
  if (val !== undefined) {
    map.delete(key)
    map.set(key, val)
  }
  return val
}

function lruSet<K, V>(map: Map<K, V>, key: K, val: V, max = MAX_COLLAB_CACHE_ENTRIES): void {
  if (map.has(key)) map.delete(key)
  map.set(key, val)
  while (map.size > max) {
    const oldest = map.keys().next().value
    if (oldest === undefined) break
    map.delete(oldest)
  }
}

export function getCachedProbe(hostKey: string, projectDir: string): CollabProbe | null {
  return lruGet(probeCache, `${hostKey}:${projectDir}`)?.probe ?? null
}

export function invalidateCollabCache(hostKey: string, projectDir: string): void {
  probeCache.delete(`${hostKey}:${projectDir}`)
}

function statusHash(status: CollabStatus): string {
  const { checkedAt: _ignore, ...rest } = status
  return createHash('sha256').update(JSON.stringify(rest)).digest('hex')
}

export async function readCollabOverride(
  orca: OrcaWorkerApi,
  hostKey: string,
  projectDir: string
): Promise<CollabTierOverride> {
  try {
    const val = await orca.storage.get(overrideStorageKey(hostKey, projectDir))
    if (val === 'auto' || val === 'personal' || val === 'overleaf' || val === 'shared') return val
  } catch {
    // ignore
  }
  return 'auto'
}

export async function readReviewSharing(
  orca: OrcaWorkerApi,
  hostKey: string,
  projectDir: string,
  effectiveTier: CollabTier
): Promise<ReviewSharing> {
  try {
    const val = await orca.storage.get(sharingStorageKey(hostKey, projectDir))
    if (val === 'private' || val === 'shared') return val
  } catch {
    // ignore
  }
  try {
    const def = await orca.settings.get('reviewSharingDefault')
    if (def === 'private' || def === 'shared') return def
  } catch {
    // ignore
  }
  return effectiveTier === 'shared' ? 'shared' : 'private'
}

async function readSetting<T>(orca: OrcaWorkerApi, key: string, fallback: T): Promise<T> {
  try {
    const val = await orca.settings.get(key)
    return val === undefined || val === null ? fallback : (val as T)
  } catch {
    return fallback
  }
}

export async function detectCollabStatus({
  orca,
  projectDir,
  transport,
  workspace,
  refresh = false,
  emit = true
}: {
  orca: OrcaWorkerApi
  projectDir: string
  transport: CompileTransport
  workspace?: WorkspaceEntry | null
  refresh?: boolean
  emit?: boolean
}): Promise<CollabStatus> {
  const hKey = hostKeyOf(workspace, transport)
  const cacheKey = `${hKey}:${projectDir}`
  const backend = createCollabBackend(projectDir, transport, workspace)

  const [
    collabAutoDetect,
    githubSync,
    ghPathSetting,
    gheHostsRaw,
    override,
    probe
  ] = await Promise.all([
    readSetting(orca, 'collabAutoDetect', true),
    readSetting(orca, 'githubSync', true),
    readSetting(orca, 'ghPath', ''),
    readSetting(orca, 'githubEnterpriseHosts', ''),
    readCollabOverride(orca, hKey, projectDir),
    backend.probe()
  ])

  const cached = !refresh ? lruGet(probeCache, cacheKey) : undefined
  if (
    cached &&
    cached.gitConfigMtimeMs === probe.gitConfigMtimeMs &&
    cached.head === probe.head &&
    Date.now() - cached.checkedAt < 60_000
  ) {
    return cached.status
  }

  const gheHosts = String(gheHostsRaw || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)

  const effectiveOverride: CollabTierOverride = collabAutoDetect ? override : override === 'auto' ? 'personal' : override

  const cls = evaluateCollabClassification(probe, {
    override: effectiveOverride,
    gheHosts,
    githubSync: Boolean(githubSync)
  })

  const sharing = await readReviewSharing(orca, hKey, projectDir, cls.effective)
  const layout: CollabStatus['review']['layout'] =
    probe.review.v2 && probe.review.legacy
      ? 'mixed'
      : probe.review.v2
        ? 'v2'
        : probe.review.legacy
          ? 'legacy'
          : 'none'

  const setup: CollabSetupStep[] = []
  let readiness: CollabReadiness = 'ready'
  let sync: SyncCounts | null = null
  let overleaf: CollabStatus['overleaf'] = null
  let github: GithubLinkStatus | null = null
  let outboxSummary: CollabStatus['outbox'] = { pending: 0, needsPush: 0, failed: 0 }

  for (const r of cls.remotes) {
    if (r.hadEmbeddedCredential) {
      setup.push({
        id: 'move-embedded-credential',
        title: `Move embedded credential out of remote "${r.name}"`,
        done: false,
        detail: r.displayUrl
      })
    }
  }

  if (cls.primaryRemote && probe.isGitRepo) {
    const isUpstreamRemote = probe.upstream?.remote === cls.primaryRemote.name
    const detectedRemoteBranch = probe.remoteBranches?.[cls.primaryRemote.name] ?? null
    const remoteBranch =
      cls.primaryRemote.kind === 'overleaf'
        ? detectedRemoteBranch || 'master'
        : (isUpstreamRemote ? probe.upstream?.mergeRef?.replace(/^refs\/heads\//, '') : null) ||
          detectedRemoteBranch ||
          probe.branch ||
          'main'
    let ahead = 0
    let behind = 0
    const overleafExclude =
      cls.primaryRemote.kind === 'overleaf' ? await computeOverleafExcludedTrackedFiles(backend) : []
    if (isUpstreamRemote && probe.trackingCounts && cls.primaryRemote.kind !== 'overleaf') {
      ahead = probe.trackingCounts.ahead
      behind = probe.trackingCounts.behind
    } else if (probe.head) {
      const counts = await backend
        .gitSync({
          action: 'counts',
          remote: cls.primaryRemote.name,
          branch: probe.branch || 'master',
          targetBranch: remoteBranch,
          ...(overleafExclude.length > 0 ? { overleafExclude } : {})
        })
        .catch(() => null)
      if (counts?.ok) {
        ahead = counts.ahead ?? 0
        behind = counts.behind ?? 0
      } else if (isUpstreamRemote && probe.trackingCounts) {
        ahead = probe.trackingCounts.ahead
        behind = probe.trackingCounts.behind
      }
    }
    sync = {
      remote: cls.primaryRemote.name,
      localBranch: probe.branch,
      remoteBranch,
      ahead,
      behind,
      fetchedAt: probe.fetchHeadMtimeMs,
      stale: probe.fetchHeadMtimeMs === null
    }
  }

  if (cls.effective === 'overleaf' || cls.overleafRemote || cls.overleafProjectId) {
    const protection = await getSecretsProtection(orca)
    const token =
      protection === 'os-keyring'
        ? await readSecretSafe(orca, SECRET_GIT_TOKEN)
        : null

    overleaf = {
      projectId: cls.overleafProjectId,
      remoteName: cls.overleafRemote?.name ?? null,
      hasToken: Boolean(token),
      protection
    }

    if (cls.effective === 'overleaf') {
      if (!cls.overleafRemote) {
        readiness = 'needs-setup'
        setup.push({
          id: 'overleaf-remote',
          title: 'Add Overleaf Git remote (git.overleaf.com/<projectId>)',
          done: false
        })
      }
      if (protection === 'unavailable') {
        readiness = 'needs-setup'
        setup.push({ id: 'keyring', title: "Orca's encrypted secret store required for Overleaf token", done: false })
      } else {
        setup.push({ id: 'keyring', title: "Orca's encrypted secret store available", done: true })
        setup.push({
          id: 'overleaf-token',
          title: 'Save Overleaf Git token',
          done: Boolean(token),
          url: 'https://www.overleaf.com/user/settings'
        })
        if (!token) readiness = 'needs-setup'
      }
    }
  }

  if (cls.effective === 'shared' && (cls.provider === 'github' || cls.provider === 'ghe') && githubSync) {
    const ghTarget = cls.githubRemote ?? cls.primaryRemote
    const ghHost = ghTarget?.host || 'github.com'
    const ghOwner = ghTarget?.owner ?? null
    const ghRepo = ghTarget?.repo ?? null

    const runnerInfo = await resolveGhRunner({
      host: ghHost,
      ghPathSetting: String(ghPathSetting || ''),
      backend,
      probeGhPath: probe.ghPath,
      forceRefresh: refresh
    })

    let linkedPr: GithubPrRef | null = null
    let lastSyncAt: number | null = null
    let stale = false

    if (!runnerInfo.ghFound) {
      readiness = 'needs-setup'
      setup.push({
        id: 'gh-install',
        title: 'Install GitHub CLI (gh)',
        done: false,
        command: 'brew install gh'
      })
    } else {
      setup.push({ id: 'gh-install', title: 'GitHub CLI installed', done: true })
      if (!runnerInfo.authed) {
        readiness = 'needs-setup'
        setup.push({
          id: 'gh-auth',
          title: `Authenticate gh for ${ghHost}`,
          done: false,
          command: `gh auth login --hostname ${ghHost}`
        })
      } else {
        setup.push({
          id: 'gh-auth',
          title: `Authenticated as ${runnerInfo.login ?? 'GitHub user'}`,
          done: true
        })

        if (ghOwner && ghRepo && runnerInfo.runner) {
          const storedLink = await readStoredPrLink(orca, hKey, projectDir, probe.branch)
          if (storedLink && storedLink.owner === ghOwner && storedLink.repo === ghRepo) {
            linkedPr = await fetchPrByNumber({
              host: ghHost,
              owner: ghOwner,
              repo: ghRepo,
              prNumber: storedLink.pr,
              runner: runnerInfo.runner,
              ghPath: runnerInfo.ghPath,
              backend
            })
            if (linkedPr && (linkedPr.state === 'closed' || linkedPr.state === 'merged')) {
              await writeStoredPrLink(orca, hKey, projectDir, probe.branch, null)
            }
          } else if (probe.branch) {
            const det = await detectPrForBranch({
              host: ghHost,
              owner: ghOwner,
              repo: ghRepo,
              branch: probe.branch,
              runner: runnerInfo.runner,
              ghPath: runnerInfo.ghPath,
              backend
            })
            if (det.networkError) {
              readiness = 'degraded'
              stale = true
            } else if (det.pr && det.candidates.length === 1) {
              linkedPr = det.pr
              await writeStoredPrLink(orca, hKey, projectDir, probe.branch, {
                host: ghHost,
                owner: ghOwner,
                repo: ghRepo,
                pr: linkedPr.number
              })
            }
          }

          if (linkedPr) {
            const cachedPr = await readCachedPrThreads(orca, ghHost, ghOwner, ghRepo, linkedPr.number)
            lastSyncAt = cachedPr?.fetchedAt || null
            const ob = await readOutbox(orca, ghHost, ghOwner, ghRepo, linkedPr.number)
            outboxSummary = {
              pending: ob.filter((e) => e.state === 'pending' || e.state === 'in-flight').length,
              needsPush: ob.filter((e) => e.state === 'needs-push').length,
              failed: ob.filter((e) => e.state === 'failed').length
            }
            setup.push({ id: 'gh-link-pr', title: `Linked PR #${linkedPr.number}`, done: true })
          } else {
            if (readiness === 'ready') readiness = 'needs-setup'
            setup.push({ id: 'gh-link-pr', title: 'Link or create a review PR', done: false })
          }
        }
      }
    }

    const rl = runnerInfo.runner ? getGhRateLimit(runnerInfo.runner, ghHost) : null
    github = {
      runner: runnerInfo.runner,
      ghFound: runnerInfo.ghFound,
      authed: runnerInfo.authed,
      login: runnerInfo.login,
      pr: linkedPr,
      lastSyncAt,
      stale,
      rateLimit: rl ? { remaining: rl.remaining, resetAt: rl.resetAt } : null
    }
  }

  const status: CollabStatus = {
    projectDir,
    hostKey: hKey,
    workspaceId: workspace?.id ?? null,
    isRemoteWorkspace: transport.kind === 'ssh',
    isGitRepo: probe.isGitRepo,
    branch: probe.branch,
    head: probe.head,
    detected: cls.detected,
    override,
    effective: cls.effective,
    provider: cls.provider,
    capabilities: cls.capabilities,
    reason: cls.reason,
    readiness,
    remotes: cls.remotes,
    sync,
    overleaf,
    github,
    review: {
      layout,
      sharing,
      tracked: probe.review.tracked,
      uncommitted: probe.review.uncommitted
    },
    outbox: outboxSummary,
    ...(probe.inMerge ? { inMerge: true } : {}),
    ...(typeof probe.uncommittedCount === 'number' ? { uncommittedCount: probe.uncommittedCount } : {}),
    setup,
    checkedAt: Date.now()
  }

  lruSet(probeCache, cacheKey, {
    probe,
    status,
    gitConfigMtimeMs: probe.gitConfigMtimeMs,
    head: probe.head,
    checkedAt: status.checkedAt
  })

  if (emit) {
    const h = statusHash(status)
    if (lruGet(lastEmittedHash, cacheKey) !== h) {
      lruSet(lastEmittedHash, cacheKey, h)
      try {
        orca.panels.post('collab.changed', status)
      } catch {
        // ignore if no panel open
      }
    }
  }

  return status
}
