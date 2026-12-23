// Agent Edit Lens hook (#6), Ask an Agent RPCs (#7), and StatusBar sync helper.
import * as path from 'node:path'
import type { JsonValue, OrcaWorkerApi, PluginHooks } from 'orca/worker'
import type { PluginPanelEvents } from 'orca'
import { isInside, isInsidePosix } from '../tex/paths'
import { discoverAgentTargets, executeAgentAsk, type AgentAskDeps } from './ask'

export const STATUS_BAR_ITEM_ID = 'lumen-build-status'
export const MAX_STATUS_TEXT_LEN = 64
export const MAX_STATUS_TOOLTIP_LEN = 256

const EDIT_TOOL_RE = /^(?:edit|write|multi_?edit|notebook_?edit|edit_?file|write_?file|write_to_file|create_?file|replace_file_content|multi_replace_file_content|apply_patch|patch|str_replace(?:_editor)?)$/i
const PATH_KEYS = ['file_path', 'filePath', 'path', 'TargetFile', 'target_file', 'file', 'filename']

export type ActiveProjectEntry =
  | string
  | { projectDir: string; isRemote?: boolean; hostKey?: string; workspaceId?: string | null }

export type AgentEditedPayload = PluginPanelEvents['agent.edited']

export function isEditToolName(tool: string): boolean {
  if (typeof tool !== 'string') return false
  const trimmed = tool.trim()
  if (!trimmed) return false
  if (EDIT_TOOL_RE.test(trimmed)) return true
  return /\b(?:edit|write|replace|patch)\b/i.test(trimmed) && !/\b(?:read|view|list|search|grep|find)\b/i.test(trimmed)
}

export function extractToolFilePaths(input: JsonValue | undefined): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  const add = (val: unknown) => {
    if (typeof val === 'string') {
      const trimmed = val.trim()
      if (trimmed && !seen.has(trimmed)) {
        seen.add(trimmed)
        out.push(trimmed)
      }
    }
  }
  const visit = (node: unknown, depth: number) => {
    if (!node || depth > 3) return
    if (Array.isArray(node)) {
      for (const item of node) visit(item, depth + 1)
      return
    }
    if (typeof node === 'object') {
      const obj = node as Record<string, unknown>
      for (const k of PATH_KEYS) add(obj[k])
      if (Array.isArray(obj.paths)) {
        for (const p of obj.paths) add(p)
      }
      if (Array.isArray(obj.files)) {
        for (const f of obj.files) visit(f, depth + 1)
      }
      if (Array.isArray(obj.edits)) {
        for (const e of obj.edits) visit(e, depth + 1)
      }
    }
  }
  visit(input, 0)
  return out
}

export function handleAgentToolAfter(
  event: PluginHooks['agent.tool.after']['event'],
  getActiveProjectDirs: () => ReadonlyArray<ActiveProjectEntry>,
  postToSession: (eventName: 'agent.edited', payload: AgentEditedPayload) => void,
  now = Date.now()
): AgentEditedPayload[] {
  if (!event || !isEditToolName(event.tool)) return []
  const filePaths = extractToolFilePaths(event.input)
  if (filePaths.length === 0) return []

  const projects = getActiveProjectDirs()
  if (projects.length === 0) return []

  const emitted: AgentEditedPayload[] = []
  for (const rawFile of filePaths) {
    for (const entry of projects) {
      const projectDir = typeof entry === 'string' ? entry : entry.projectDir
      if (!projectDir) continue
      const isRemote = typeof entry === 'object' ? Boolean(entry.isRemote) : false
      const normFile = isRemote ? path.posix.normalize(rawFile.replace(/\\/g, '/')) : path.resolve(projectDir, rawFile)
      const normProj = isRemote ? path.posix.normalize(projectDir.replace(/\\/g, '/')) : path.resolve(projectDir)

      const inside = isRemote ? isInsidePosix(normProj, normFile) : isInside(normProj, normFile)
      if (!inside) continue

      const rel = isRemote
        ? path.posix.relative(normProj, normFile)
        : path.relative(normProj, normFile).split(path.sep).join('/')
      if (!rel || rel.startsWith('..')) continue
      // Ignore Lumen internal review / suggestion sidecars so they don't flash as paper edits
      if (rel.startsWith('.lumen/') || rel.startsWith('.lumen-review/') || rel === '.lumen-review.json') continue

      const payload: AgentEditedPayload = {
        ...(typeof entry === 'object' && entry.hostKey !== undefined ? { hostKey: entry.hostKey } : {}),
        ...(typeof entry === 'object' && entry.workspaceId !== undefined ? { workspaceId: entry.workspaceId } : {}),
        projectDir,
        file: normFile,
        rel,
        agent: event.agent || 'agent',
        ...(event.terminalId ? { terminalId: event.terminalId } : {}),
        at: now
      }
      postToSession('agent.edited', payload)
      emitted.push(payload)
      break
    }
  }
  return emitted
}

function clampString(value: string, maxLen: number): string {
  if (value.length <= maxLen) return value
  if (maxLen <= 1) return value.slice(0, maxLen)
  return `${value.slice(0, maxLen - 1)}…`
}

export interface StatusBarSyncInput {
  text?: string
  tone?: 'neutral' | 'accent' | 'success' | 'warning' | 'danger'
  tooltip?: string
  visible: boolean
}

export function clampStatusBarPayload(input: StatusBarSyncInput): {
  id: string
  text?: string
  tone?: 'neutral' | 'accent' | 'success' | 'warning' | 'danger'
  tooltip?: string
  visible: boolean
} {
  return {
    id: STATUS_BAR_ITEM_ID,
    ...(typeof input.text === 'string' ? { text: clampString(input.text, MAX_STATUS_TEXT_LEN) } : {}),
    ...(input.tone ? { tone: input.tone } : {}),
    ...(typeof input.tooltip === 'string' ? { tooltip: clampString(input.tooltip, MAX_STATUS_TOOLTIP_LEN) } : {}),
    visible: Boolean(input.visible)
  }
}

export async function syncStatusBar(orca: OrcaWorkerApi, input: StatusBarSyncInput): Promise<{ ok: true }> {
  if (!orca.host.has('statusBar.update')) {
    return { ok: true }
  }
  const payload = clampStatusBarPayload(input)
  await orca.host.call('statusBar.update', payload).catch(() => null)
  return { ok: true }
}

export interface AgentHandlerDeps extends AgentAskDeps {
  getActiveProjectDirs(): ReadonlyArray<ActiveProjectEntry>
}

export function registerAgentHandlers(orca: OrcaWorkerApi, deps: AgentHandlerDeps): { dispose(): void } {
  const disposables: Array<{ dispose(): void }> = []

  try {
    disposables.push(
      orca.hooks.on('agent.tool.after', (event) => {
        try {
          handleAgentToolAfter(event, () => deps.getActiveProjectDirs(), (name, payload) => {
            orca.panels.post(name, payload)
          })
        } catch {
          // Observe-only hook must never throw
        }
      })
    )
  } catch {
    // Hook may not be available in minimal test hosts
  }

  disposables.push(
    orca.panels.handle('agent.targets', async (input) => {
      return discoverAgentTargets(orca, deps, input ?? {})
    })
  )

  disposables.push(
    orca.panels.handle('agent.ask', async (input) => {
      return executeAgentAsk(orca, deps, input)
    })
  )

  disposables.push(
    orca.panels.handle('agent.focusTerminal', async (input) => {
      const terminalId = typeof input?.terminalId === 'string' ? input.terminalId.trim() : ''
      if (!terminalId || !orca.host.has('terminal.focus')) {
        return { focused: false }
      }
      try {
        const res = await orca.host.call('terminal.focus', { terminalId })
        return { focused: Boolean(res?.focused) }
      } catch {
        return { focused: false }
      }
    })
  )

  disposables.push(
    orca.panels.handle('statusBar.sync', async (input) => {
      return syncStatusBar(orca, {
        text: typeof input?.text === 'string' ? input.text : '',
        tone: input?.tone,
        tooltip: typeof input?.tooltip === 'string' ? input.tooltip : undefined,
        visible: Boolean(input?.visible)
      })
    })
  )

  return {
    dispose() {
      for (const d of disposables) {
        try {
          d.dispose()
        } catch {
          // Ignore
        }
      }
    }
  }
}
