// Ask an Agent (#7): structured prompt builder and guarded agent.launch / terminal.sendText dispatch.
import { randomUUID } from 'node:crypto'
import type { OrcaWorkerApi } from 'orca/worker'
import { AGENT_SUGGESTIONS_DIR } from './suggestions'

export interface AgentAskInput {
  sessionId: string
  file: string
  startLine: number
  endLine: number
  selectedText: string
  prompt: string
  targetTerminalId?: string
  agentKind?: string
  venue?: string
}

export interface AgentAskResult {
  ok: boolean
  mode: 'launched' | 'sent'
  terminalId: string
  requestId: string
  message?: string
}

export interface AgentAskDeps {
  resolveSessionWorkspace(sessionId: string): Promise<{ workspaceId?: string | null; projectDir?: string | null } | null>
  recordRequestMeta?(requestId: string, meta: { kind: string; label: string; projectDir?: string | null }): void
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

export async function executeAgentAsk(
  orca: OrcaWorkerApi,
  deps: AgentAskDeps,
  input: AgentAskInput
): Promise<AgentAskResult> {
  const requestId = randomUUID().slice(0, 12)
  const promptText = typeof input?.prompt === 'string' ? input.prompt.trim() : ''
  const file = typeof input?.file === 'string' ? input.file.trim() : ''
  if (!promptText || !file) {
    return {
      ok: false,
      mode: input?.targetTerminalId ? 'sent' : 'launched',
      terminalId: input?.targetTerminalId ?? '',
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
  const agentKind = typeof input.agentKind === 'string' && input.agentKind.trim() ? input.agentKind.trim() : 'claude'

  if (typeof input.targetTerminalId === 'string' && input.targetTerminalId.trim()) {
    const terminalId = input.targetTerminalId.trim()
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

  if (!orca.host.has('agent.launch')) {
    return {
      ok: false,
      mode: 'launched',
      terminalId: '',
      requestId,
      message: 'agent.launch is unavailable in this Orca host version.'
    }
  }

  let workspaceId = sessionInfo?.workspaceId ?? null
  if (!workspaceId && orca.host.has('workspace.readContext')) {
    const ctx = await orca.host.call('workspace.readContext', {}).catch(() => null)
    workspaceId = ctx?.workspaceId ?? null
  }
  if (!workspaceId) {
    return {
      ok: false,
      mode: 'launched',
      terminalId: '',
      requestId,
      message: 'No active workspaceId found to launch an agent.'
    }
  }

  try {
    const launched = await orca.host.call('agent.launch', {
      workspaceId,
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
