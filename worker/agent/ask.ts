// Ask an Agent (#7): structured prompt builder, paired-environment target/model discovery,
// and guarded agent.launch / agent.send / terminal.sendText dispatch.
import { randomUUID } from 'node:crypto'
import * as path from 'node:path'
import type { OrcaWorkerApi } from 'orca/worker'
import type {
  AgentModelChoice,
  AgentModelEffortChoice,
  AgentTargetsResult,
  InstalledAgentChoice,
  RunningAgentChoice
} from '../../src/protocol'
import {
  execOrcaCliRaw,
  parseEnvironmentWorkspaceId,
  worktreeSelectorForWorkspace
} from '../transport/ssh-resolve'
import { AGENT_SUGGESTIONS_DIR } from './suggestions'

export interface AgentAskInput {
  sessionId: string
  file: string
  startLine: number
  endLine: number
  selectedText: string
  prompt: string
  targetTerminalId?: string
  targetSessionId?: string
  agentKind?: string
  model?: string
  effort?: string
  venue?: string
}

export interface AgentAskResult {
  ok: boolean
  mode: 'launched' | 'sent'
  terminalId: string
  requestId: string
  message?: string
}

export interface AgentTargetsInput {
  sessionId?: string
  workspaceId?: string
  projectDir?: string
  refresh?: boolean
}

export interface SessionWorkspaceInfo {
  workspaceId?: string | null
  environmentId?: string | null
  environmentName?: string | null
  projectDir?: string | null
}

export type ExecOrcaCliFn = (args: string[], opts?: { timeoutMs?: number }) => Promise<unknown>

export interface AgentAskDeps {
  resolveSessionWorkspace(sessionId: string): Promise<SessionWorkspaceInfo | null>
  recordRequestMeta?(requestId: string, meta: { kind: string; label: string; projectDir?: string | null }): void
  execOrcaCli?: ExecOrcaCliFn
}

const DEFAULT_INSTALLED_AGENTS: readonly InstalledAgentChoice[] = [
  { id: 'claude', name: 'Claude', models: [] },
  { id: 'codex', name: 'Codex', models: [] },
  { id: 'gemini', name: 'Gemini', models: [] },
  { id: 'opencode', name: 'OpenCode', models: [] }
]

const CATALOG_TTL_MS = 60_000
const catalogCache = new Map<string, { at: number; installed: InstalledAgentChoice[] }>()

export function clearAgentCatalogCache(): void {
  catalogCache.clear()
}

/** Validates a single CLI option value (no leading dash, no control chars, bounded length). */
export function sanitizeCliToken(raw: unknown, maxLen = 200): string | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!trimmed || trimmed.length > maxLen) return null
  if (trimmed.startsWith('-')) return null
  if (/[\0\r\n]/.test(trimmed)) return null
  return trimmed
}

function normalizePosixDir(p: string | null | undefined): string {
  if (typeof p !== 'string' || !p.trim()) return ''
  const norm = path.posix.normalize(p.trim().replace(/\\/g, '/'))
  return norm.length > 1 ? norm.replace(/\/+$/, '') : norm
}

function worktreePathFromId(id: string | null | undefined): string {
  if (typeof id !== 'string') return ''
  const sep = id.indexOf('::')
  if (sep < 0) return ''
  return normalizePosixDir(id.slice(sep + 2))
}

function agentMatchesWorkspace(
  rowWorktreeId: string | null | undefined,
  rawWorktreeId: string | null,
  projectDir: string | null
): boolean {
  if (!rowWorktreeId) return false
  if (rawWorktreeId && rowWorktreeId === rawWorktreeId) return true
  const normRowPath = worktreePathFromId(rowWorktreeId)
  if (!normRowPath) return false
  const normTargetPath = normalizePosixDir(projectDir) || worktreePathFromId(rawWorktreeId)
  return Boolean(normTargetPath && normRowPath === normTargetPath)
}

function parseModelsCatalog(raw: unknown): Map<string, AgentModelChoice[]> {
  const byAgent = new Map<string, AgentModelChoice[]>()
  if (!Array.isArray(raw)) return byAgent
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue
    const obj = entry as Record<string, unknown>
    const agentId = sanitizeCliToken(obj.agent, 80)
    if (!agentId || !Array.isArray(obj.models)) continue
    const models: AgentModelChoice[] = []
    for (const m of obj.models) {
      if (!m || typeof m !== 'object') continue
      const mObj = m as Record<string, unknown>
      const id = sanitizeCliToken(mObj.id, 160)
      if (!id) continue
      const label = typeof mObj.label === 'string' && mObj.label.trim() ? mObj.label.trim() : id
      const efforts: AgentModelEffortChoice[] = []
      if (Array.isArray(mObj.efforts)) {
        for (const ef of mObj.efforts) {
          if (typeof ef === 'string') {
            const v = sanitizeCliToken(ef, 64)
            if (v) efforts.push({ value: v, label: v })
          } else if (ef && typeof ef === 'object') {
            const efObj = ef as Record<string, unknown>
            const v = sanitizeCliToken(efObj.value, 64)
            if (!v) continue
            const l = typeof efObj.label === 'string' && efObj.label.trim() ? efObj.label.trim() : v
            efforts.push({ value: v, label: l })
          }
        }
      }
      const defaultEffort = sanitizeCliToken(mObj.defaultEffort, 64) ?? undefined
      models.push({
        id,
        label,
        ...(mObj.isDefault === true ? { isDefault: true } : {}),
        ...(defaultEffort ? { defaultEffort } : {}),
        efforts
      })
    }
    byAgent.set(agentId, models)
  }
  return byAgent
}

function parseInstalledAgents(raw: unknown, modelsByAgent: Map<string, AgentModelChoice[]>): InstalledAgentChoice[] {
  const arr =
    raw && typeof raw === 'object' && Array.isArray((raw as { agents?: unknown[] }).agents)
      ? ((raw as { agents: unknown[] }).agents)
      : []
  const out: InstalledAgentChoice[] = []
  const seen = new Set<string>()
  for (const item of arr) {
    if (!item || typeof item !== 'object') continue
    const obj = item as Record<string, unknown>
    const id = sanitizeCliToken(obj.id, 80)
    if (!id || seen.has(id)) continue
    seen.add(id)
    const name = typeof obj.name === 'string' && obj.name.trim() ? obj.name.trim() : id
    out.push({
      id,
      name,
      ...(obj.default === true ? { isDefault: true } : {}),
      models: modelsByAgent.get(id) ?? []
    })
  }
  return out
}

function parseCliRunningAgents(
  raw: unknown,
  rawWorktreeId: string | null,
  projectDir: string | null
): RunningAgentChoice[] {
  const arr =
    raw && typeof raw === 'object' && Array.isArray((raw as { agents?: unknown[] }).agents)
      ? ((raw as { agents: unknown[] }).agents)
      : []
  const out: RunningAgentChoice[] = []
  const seen = new Set<string>()
  for (const item of arr) {
    if (!item || typeof item !== 'object') continue
    const obj = item as Record<string, unknown>
    const rowWorktreeId = typeof obj.worktreeId === 'string' ? obj.worktreeId : null
    if (!agentMatchesWorkspace(rowWorktreeId, rawWorktreeId, projectDir)) continue
    const kind = obj.kind === 'chat' ? 'chat' : 'terminal'
    const agent = typeof obj.agent === 'string' && obj.agent.trim() ? obj.agent.trim() : 'agent'
    const title = typeof obj.title === 'string' && obj.title.trim() ? obj.title.trim() : agent
    const state = typeof obj.state === 'string' && obj.state.trim() ? obj.state.trim() : 'ready'

    if (kind === 'chat') {
      const sessionId = sanitizeCliToken(obj.orcaSessionId ?? obj.sessionId, 160)
      if (!sessionId) continue
      const key = `chat:${sessionId}`
      if (seen.has(key)) continue
      seen.add(key)
      out.push({ targetKind: 'chat', sessionId, agent, title, state })
    } else {
      const terminalId = sanitizeCliToken(obj.terminalHandle ?? obj.terminalId, 160)
      if (!terminalId) continue
      const key = `term:${terminalId}`
      if (seen.has(key)) continue
      seen.add(key)
      out.push({ targetKind: 'terminal', terminalId, agent, title, state })
    }
  }
  return out
}

export async function discoverAgentTargets(
  orca: OrcaWorkerApi,
  deps: AgentAskDeps,
  input: AgentTargetsInput = {}
): Promise<AgentTargetsResult> {
  const execCli: ExecOrcaCliFn = deps.execOrcaCli ?? ((args, opts) => execOrcaCliRaw(args, opts))
  const sessionInfo = input.sessionId
    ? await deps.resolveSessionWorkspace(input.sessionId).catch(() => null)
    : null
  const rawWsId = sessionInfo?.workspaceId ?? input.workspaceId ?? null
  const parsedWs = parseEnvironmentWorkspaceId(rawWsId)
  const envId = sanitizeCliToken(sessionInfo?.environmentId ?? parsedWs.environmentId, 128)
  const rawWorktreeId = parsedWs.worktreeId
  const projectDir = sessionInfo?.projectDir ?? input.projectDir ?? null
  const hostLabel =
    typeof sessionInfo?.environmentName === 'string' && sessionInfo.environmentName.trim()
      ? sessionInfo.environmentName.trim()
      : undefined
  const envArgs = envId ? ['--environment', envId] : []
  const cacheKey = envId || 'local'

  // 1. Running agents: query CLI (supports paired environments + chats) and merge local host API when local
  const runningPromise = execCli(['agent', 'list', ...envArgs], { timeoutMs: 12_000 })
    .then((res) => parseCliRunningAgents(res, rawWorktreeId, projectDir))
    .catch(() => [] as RunningAgentChoice[])

  const hostRunningPromise =
    !envId && orca.host.has('agents.list')
      ? orca.host
          .call('agents.list', rawWorktreeId ? { workspaceId: rawWorktreeId } : undefined)
          .then((res: { agents?: Array<{ terminalId?: string | null; agent?: string | null; title?: string | null; state?: string }> } | null) =>
            (res?.agents ?? [])
              .filter((a): a is { terminalId: string; agent?: string | null; title?: string | null; state?: string } => Boolean(a?.terminalId))
              .map(
                (a): RunningAgentChoice => ({
                  targetKind: 'terminal',
                  terminalId: a.terminalId,
                  agent: a.agent || 'agent',
                  title: a.title || a.agent || 'Running agent',
                  state: a.state || 'ready'
                })
              )
          )
          .catch(() => [] as RunningAgentChoice[])
      : Promise.resolve([] as RunningAgentChoice[])

  // 2. Installed agents + live models/efforts (cached per environment for 60s)
  const cached = !input.refresh ? catalogCache.get(cacheKey) : undefined
  const catalogPromise: Promise<InstalledAgentChoice[]> =
    cached && Date.now() - cached.at < CATALOG_TTL_MS
      ? Promise.resolve(cached.installed)
      : Promise.all([
          execCli(['agent', 'installed', ...envArgs], { timeoutMs: 12_000 }).catch(() => null),
          execCli(['agent', 'models', ...envArgs], { timeoutMs: 18_000 }).catch(() => null)
        ]).then(([installedRaw, modelsRaw]) => {
          const modelsByAgent = parseModelsCatalog(modelsRaw)
          const parsed = parseInstalledAgents(installedRaw, modelsByAgent)
          const finalList =
            parsed.length > 0
              ? parsed
              : DEFAULT_INSTALLED_AGENTS.map((a) => ({
                  ...a,
                  models: modelsByAgent.get(a.id) ?? []
                }))
          if (parsed.length > 0 || modelsByAgent.size > 0) {
            catalogCache.set(cacheKey, { at: Date.now(), installed: finalList })
          }
          return finalList
        })

  const [cliRunning, hostRunning, installed] = await Promise.all([
    runningPromise,
    hostRunningPromise,
    catalogPromise
  ])

  const mergedRunning: RunningAgentChoice[] = []
  const seenKeys = new Set<string>()
  for (const r of [...cliRunning, ...hostRunning]) {
    const key = r.targetKind === 'chat' ? `chat:${r.sessionId}` : `term:${r.terminalId}`
    if (seenKeys.has(key)) continue
    seenKeys.add(key)
    mergedRunning.push(r)
  }

  return {
    ...(hostLabel ? { hostLabel } : {}),
    isRemoteEnvironment: Boolean(envId),
    running: mergedRunning,
    installed
  }
}

export function buildAgentAskPrompt({
  requestId,
  file,
  startLine,
  endLine,
  selectedText,
  prompt,
  venue
}: {
  requestId: string
  file: string
  startLine: number
  endLine: number
  selectedText: string
  prompt: string
  venue?: string
}): string {
  const safeFile = file.replace(/[\r\n]/g, '').trim() || 'main.tex'
  const outPath = `${AGENT_SUGGESTIONS_DIR}/${requestId}.json`
  const lines = [
    `[Lumen TeX Review Request ${requestId}]`,
    `Target: ${safeFile}:${startLine}-${endLine}${venue ? ` (Venue: ${venue})` : ''}`,
    '',
    `Task: ${prompt.trim()}`,
    '',
    'Selected LaTeX:',
    '```latex',
    selectedText,
    '```',
    '',
    'CRITICAL INSTRUCTIONS:',
    '1. Do NOT edit any .tex or .bib files directly.',
    `2. Write your proposed edits as a JSON array to \`${outPath}\`.`,
    '3. Each element must have the exact schema:',
    `   {"file": "${safeFile}", "line": ${startLine}, "original": "<exact substring from target>", "proposed": "<replacement LaTeX>", "rationale": "<brief explanation>"}`
  ]
  return lines.join('\n')
}

function extractCliLaunchHandle(raw: unknown): string {
  if (!raw || typeof raw !== 'object') return ''
  const obj = raw as Record<string, unknown>
  const launch = obj.launch as Record<string, unknown> | undefined
  const outcome = launch?.outcome as Record<string, unknown> | undefined
  if (typeof outcome?.handle === 'string' && outcome.handle.trim()) return outcome.handle.trim()
  if (typeof obj.agentTerminalHandle === 'string' && obj.agentTerminalHandle.trim()) {
    return obj.agentTerminalHandle.trim()
  }
  if (typeof obj.terminalId === 'string' && obj.terminalId.trim()) return obj.terminalId.trim()
  return ''
}

export async function executeAgentAsk(
  orca: OrcaWorkerApi,
  deps: AgentAskDeps,
  input: AgentAskInput
): Promise<AgentAskResult> {
  const execCli: ExecOrcaCliFn = deps.execOrcaCli ?? ((args, opts) => execOrcaCliRaw(args, opts))
  const requestId = randomUUID().slice(0, 12)
  const promptText = typeof input?.prompt === 'string' ? input.prompt.trim() : ''
  const file = typeof input?.file === 'string' ? input.file.trim() : ''
  const isSending = Boolean(
    (typeof input?.targetTerminalId === 'string' && input.targetTerminalId.trim()) ||
      (typeof input?.targetSessionId === 'string' && input.targetSessionId.trim())
  )
  if (!promptText || !file) {
    return {
      ok: false,
      mode: isSending ? 'sent' : 'launched',
      terminalId: input?.targetTerminalId ?? input?.targetSessionId ?? '',
      requestId,
      message: 'Both file and prompt are required.'
    }
  }

  const startLine = Number.isInteger(input.startLine) && input.startLine >= 1 ? input.startLine : 1
  const endLine = Number.isInteger(input.endLine) && input.endLine >= startLine ? input.endLine : startLine
  const structuredPrompt = buildAgentAskPrompt({
    requestId,
    file,
    startLine,
    endLine,
    selectedText: typeof input.selectedText === 'string' ? input.selectedText : '',
    prompt: promptText,
    venue: input.venue
  })

  const sessionInfo = await deps.resolveSessionWorkspace(input.sessionId).catch(() => null)
  const parsedWs = parseEnvironmentWorkspaceId(sessionInfo?.workspaceId ?? null)
  const envId = sanitizeCliToken(sessionInfo?.environmentId ?? parsedWs.environmentId, 128)
  const hostLabel =
    typeof sessionInfo?.environmentName === 'string' && sessionInfo.environmentName.trim()
      ? sessionInfo.environmentName.trim()
      : envId || undefined
  const envArgs = envId ? ['--environment', envId] : []
  const agentKind = sanitizeCliToken(input.agentKind, 80) ?? 'claude'
  const model = sanitizeCliToken(input.model, 160)
  const effort = model ? sanitizeCliToken(input.effort, 64) : null

  // 1. Send to an existing Orca Chat agent (local or paired environment)
  if (typeof input.targetSessionId === 'string' && input.targetSessionId.trim()) {
    const rawId = input.targetSessionId.trim().replace(/^orca_session_id:/, '')
    const cleanId = sanitizeCliToken(rawId, 160)
    if (!cleanId) {
      return {
        ok: false,
        mode: 'sent',
        terminalId: '',
        requestId,
        message: 'Invalid target agent session ID.'
      }
    }
    const sessionAddress = `orca_session_id:${cleanId}`
    try {
      await execCli(['agent', 'send', ...envArgs, sessionAddress, structuredPrompt], { timeoutMs: 20_000 })
      deps.recordRequestMeta?.(requestId, {
        kind: agentKind,
        label: agentKind,
        projectDir: sessionInfo?.projectDir
      })
      return {
        ok: true,
        mode: 'sent',
        terminalId: sessionAddress,
        requestId,
        message: hostLabel ? `Sent request to agent on ${hostLabel}.` : 'Sent request to agent.'
      }
    } catch (err) {
      return {
        ok: false,
        mode: 'sent',
        terminalId: sessionAddress,
        requestId,
        message: err instanceof Error ? err.message : String(err)
      }
    }
  }

  // 2. Send to an existing terminal agent
  if (typeof input.targetTerminalId === 'string' && input.targetTerminalId.trim()) {
    const terminalId = sanitizeCliToken(input.targetTerminalId, 200)
    if (!terminalId) {
      return {
        ok: false,
        mode: 'sent',
        terminalId: '',
        requestId,
        message: 'Invalid target terminal ID.'
      }
    }
    if (envId) {
      try {
        await execCli(
          ['terminal', 'send', ...envArgs, '--terminal', terminalId, '--text', structuredPrompt, '--enter'],
          { timeoutMs: 20_000 }
        )
        deps.recordRequestMeta?.(requestId, {
          kind: agentKind,
          label: agentKind,
          projectDir: sessionInfo?.projectDir
        })
        return {
          ok: true,
          mode: 'sent',
          terminalId,
          requestId,
          message: hostLabel ? `Sent request to terminal on ${hostLabel}.` : 'Sent request to agent.'
        }
      } catch (err) {
        return {
          ok: false,
          mode: 'sent',
          terminalId,
          requestId,
          message: err instanceof Error ? err.message : String(err)
        }
      }
    }

    if (!orca.host.has('terminal.sendText')) {
      return {
        ok: false,
        mode: 'sent',
        terminalId,
        requestId,
        message: 'terminal.sendText is unavailable in this Orca host version.'
      }
    }
    try {
      const res = await orca.host.call('terminal.sendText', {
        terminalId,
        text: structuredPrompt,
        enter: true
      })
      if (res.accepted) {
        deps.recordRequestMeta?.(requestId, {
          kind: agentKind,
          label: agentKind,
          projectDir: sessionInfo?.projectDir
        })
      }
      return {
        ok: Boolean(res.accepted),
        mode: 'sent',
        terminalId,
        requestId,
        ...(!res.accepted ? { message: 'Terminal did not accept input.' } : {})
      }
    } catch (err) {
      return {
        ok: false,
        mode: 'sent',
        terminalId,
        requestId,
        message: err instanceof Error ? err.message : String(err)
      }
    }
  }

  // 3. Launch a new agent
  let workspaceId = sessionInfo?.workspaceId ?? null
  if (!workspaceId && orca.host.has('workspace.readContext')) {
    const ctx = await orca.host.call('workspace.readContext', {}).catch(() => null)
    workspaceId = ctx?.workspaceId ?? null
  }
  const resolvedWs = parseEnvironmentWorkspaceId(workspaceId)
  const effectiveEnvId = envId ?? sanitizeCliToken(resolvedWs.environmentId, 128)
  const rawWorktreeId = resolvedWs.worktreeId

  if (!rawWorktreeId && !sessionInfo?.projectDir) {
    return {
      ok: false,
      mode: 'launched',
      terminalId: '',
      requestId,
      message: 'No active workspaceId found to launch an agent.'
    }
  }

  // Use Orca CLI for paired environments (--environment) or when explicit model/effort is chosen
  if (effectiveEnvId || model) {
    const selector = worktreeSelectorForWorkspace(rawWorktreeId, sessionInfo?.projectDir)
    if (!selector) {
      return {
        ok: false,
        mode: 'launched',
        terminalId: '',
        requestId,
        message: 'No workspace selector found to launch an agent.'
      }
    }
    const cliArgs = [
      'agent',
      'launch',
      ...(effectiveEnvId ? ['--environment', effectiveEnvId] : []),
      '--worktree',
      selector,
      '--agent',
      agentKind,
      ...(model ? ['--model', model] : []),
      ...(model && effort ? ['--effort', effort] : []),
      '--prompt',
      structuredPrompt
    ]
    try {
      const launchedRaw = await execCli(cliArgs, { timeoutMs: 30_000 })
      const handle = extractCliLaunchHandle(launchedRaw)
      deps.recordRequestMeta?.(requestId, {
        kind: agentKind,
        label: agentKind,
        projectDir: sessionInfo?.projectDir
      })
      const modelSuffix = model ? ` (${effort ? `${model} · ${effort}` : model})` : ''
      const hostSuffix = hostLabel ? ` on ${hostLabel}` : ''
      return {
        ok: true,
        mode: 'launched',
        terminalId: handle,
        requestId,
        message: `Launched ${agentKind}${modelSuffix}${hostSuffix}.`
      }
    } catch (err) {
      return {
        ok: false,
        mode: 'launched',
        terminalId: '',
        requestId,
        message: err instanceof Error ? err.message : String(err)
      }
    }
  }

  if (!orca.host.has('agent.launch')) {
    return {
      ok: false,
      mode: 'launched',
      terminalId: '',
      requestId,
      message: 'agent.launch is unavailable in this Orca host version.'
    }
  }

  try {
    const launched = await orca.host.call('agent.launch', {
      workspaceId: rawWorktreeId!,
      agent: agentKind,
      prompt: structuredPrompt
    })
    deps.recordRequestMeta?.(requestId, {
      kind: agentKind,
      label: agentKind,
      projectDir: sessionInfo?.projectDir
    })
    return {
      ok: true,
      mode: 'launched',
      terminalId: launched.terminalId,
      requestId
    }
  } catch (err) {
    return {
      ok: false,
      mode: 'launched',
      terminalId: '',
      requestId,
      message: err instanceof Error ? err.message : String(err)
    }
  }
}
