// Official Overleaf Git-Bridge status adapter and re-exported LaTeX markup parser.
// Zero Overleaf source code is used.
import type { OrcaWorkerApi } from 'orca/worker'
import { createCollabBackend, type CollabProbe } from '../collab/backend'
import { classifyRemote } from '../collab/classify'
import type { CompileTransport, WorkspaceEntry } from '../transport/index'
import { parseLatexReviewMarkup } from './markup'

export { parseLatexReviewMarkup }

const PROJECT_ID_HEX_RE = /^[0-9a-f]{24}$/
const PROJECT_ID_SLUG_RE = /^[A-Za-z0-9_-]{4,64}$/

export const SECRET_GIT_TOKEN = 'overleaf_git_token'

export function validateOverleafProjectId(id: unknown): string | null {
  if (typeof id !== 'string') return null
  const trimmed = id.trim()
  if (PROJECT_ID_HEX_RE.test(trimmed) || PROJECT_ID_SLUG_RE.test(trimmed)) return trimmed
  return null
}

export async function getSecretsProtection(orca: OrcaWorkerApi): Promise<'os-keyring' | 'unavailable'> {
  try {
    const maybeSecrets = orca.secrets as unknown as {
      protection?: () => Promise<'os-keyring' | 'unavailable' | { status: 'os-keyring' | 'unavailable' }>
    }
    if (typeof maybeSecrets?.protection === 'function') {
      const res = await maybeSecrets.protection()
      if (res === 'os-keyring' || (res && typeof res === 'object' && res.status === 'os-keyring')) {
        return 'os-keyring'
      }
      return 'unavailable'
    }
    if (orca.host.has('secrets.protection')) {
      const res = await orca.host.call('secrets.protection')
      return res?.status === 'os-keyring' ? 'os-keyring' : 'unavailable'
    }
  } catch {
    return 'unavailable'
  }
  return 'unavailable'
}

export async function readSecretSafe(orca: OrcaWorkerApi, key: string): Promise<string | null> {
  try {
    const val = await orca.secrets.get(key)
    return typeof val === 'string' && val.trim().length > 0 ? val.trim() : null
  } catch {
    return null
  }
}

export interface DetectedOverleafConfig {
  projectId: string | null
  remoteName: string | null
  remoteUrl: string | null
}

export function detectOverleafConfigFromProbe(probe: CollabProbe): DetectedOverleafConfig {
  // 1. Check git remotes from probe (local and SSH parity, F3)
  const upstreamName = probe.upstream?.remote ?? null
  const sortedRemotes = [...probe.remotes].sort((a, b) => {
    if (a.name === upstreamName && b.name !== upstreamName) return -1
    if (b.name === upstreamName && a.name !== upstreamName) return 1
    return 0
  })
  for (const r of sortedRemotes) {
    const info = classifyRemote(r.name, r.fetchUrl, { sshAliases: probe.sshAliases })
    if (info.kind === 'overleaf' && info.overleafProjectId) {
      return {
        projectId: info.overleafProjectId,
        remoteName: r.name,
        remoteUrl: `https://git.overleaf.com/${info.overleafProjectId}`
      }
    }
  }

  // 2. Fallback to .overleaf-sync metadata file
  let metaProjectId: string | null = null
  let metaRemoteName: string | null = null
  if (probe.overleafSyncFile) {
    try {
      const parsed = JSON.parse(probe.overleafSyncFile) as Record<string, unknown>
      metaProjectId = validateOverleafProjectId(parsed.projectId ?? parsed.id)
      if (typeof parsed.remoteName === 'string' && /^[A-Za-z0-9._-]+$/.test(parsed.remoteName)) {
        metaRemoteName = parsed.remoteName
      }
    } catch {
      metaProjectId = validateOverleafProjectId(probe.overleafSyncFile.trim())
    }
  }

  return {
    projectId: metaProjectId,
    remoteName: metaRemoteName,
    remoteUrl: metaProjectId ? `https://git.overleaf.com/${metaProjectId}` : null
  }
}

export async function detectOverleafConfig({
  projectDir,
  transport,
  workspace
}: {
  projectDir: string
  transport: CompileTransport
  workspace?: WorkspaceEntry | null
}): Promise<DetectedOverleafConfig> {
  if (!projectDir) return { projectId: null, remoteName: null, remoteUrl: null }
  const backend = createCollabBackend(projectDir, transport, workspace)
  const probe = await backend.probe().catch(() => null)
  if (!probe) return { projectId: null, remoteName: null, remoteUrl: null }
  return detectOverleafConfigFromProbe(probe)
}

export async function overleafStatus({
  orca,
  projectDir,
  transport,
  workspace
}: {
  orca: OrcaWorkerApi
  projectDir: string
  transport: CompileTransport
  workspace?: WorkspaceEntry | null
}): Promise<{
  configured: boolean
  projectId: string | null
  remoteName: string | null
  ahead: number
  behind: number
  hasToken: boolean
  protection: 'os-keyring' | 'unavailable'
  message?: string
}> {
  const protection = await getSecretsProtection(orca)
  const backend = createCollabBackend(projectDir, transport, workspace)
  const [probe, token] = await Promise.all([
    backend.probe().catch(() => null),
    protection === 'os-keyring' ? readSecretSafe(orca, SECRET_GIT_TOKEN) : Promise.resolve(null)
  ])

  const detected = probe ? detectOverleafConfigFromProbe(probe) : { projectId: null, remoteName: null, remoteUrl: null }
  const hasToken = Boolean(token)
  const configured = Boolean(detected.projectId || detected.remoteName)

  if (!configured) {
    return {
      configured: false,
      projectId: null,
      remoteName: null,
      ahead: 0,
      behind: 0,
      hasToken,
      protection,
      message: 'No Overleaf Git remote (git.overleaf.com/<id>) or .overleaf-sync file found in this project.'
    }
  }

  if (protection === 'unavailable') {
    return {
      configured,
      projectId: detected.projectId,
      remoteName: detected.remoteName,
      ahead: 0,
      behind: 0,
      hasToken: false,
      protection,
      message: 'Secret storage is unavailable; Overleaf Git tokens cannot be stored securely on this system.'
    }
  }

  if (detected.remoteName && token) {
    const targetBranch = probe?.remoteBranches?.[detected.remoteName] || 'master'
    const res = await backend.gitSync({
      action: 'fetch',
      remote: detected.remoteName,
      branch: probe?.branch || targetBranch,
      targetBranch,
      credential: { kind: 'askpass-token', token }
    })
    if (!res.ok) {
      return {
        configured: true,
        projectId: detected.projectId,
        remoteName: detected.remoteName,
        ahead: res.ahead ?? 0,
        behind: res.behind ?? 0,
        hasToken,
        protection,
        message: 'Could not reach Overleaf Git Bridge (check token or network).'
      }
    }
    return {
      configured: true,
      projectId: detected.projectId,
      remoteName: detected.remoteName,
      ahead: res.ahead ?? 0,
      behind: res.behind ?? 0,
      hasToken,
      protection
    }
  }

  return {
    configured: true,
    projectId: detected.projectId,
    remoteName: detected.remoteName,
    ahead: 0,
    behind: 0,
    hasToken,
    protection,
    message: !hasToken
      ? 'Add an Overleaf Git token in Secrets to check Git-Bridge ahead/behind status.'
      : undefined
  }
}
