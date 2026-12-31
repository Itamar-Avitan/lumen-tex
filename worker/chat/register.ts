// Chat mode RPCs: chat.agents, chat.start, chat.poll (long poll), chat.stop.
import { randomUUID } from 'node:crypto'
import type { OrcaWorkerApi } from 'orca/worker'
import type { AgentModelChoice, ChatAgentChoice } from '../../src/protocol'
import { discoverAgentTargets, type AgentAskDeps } from '../agent/ask'
import { agyModelId } from './agy'
import { CHAT_AGENTS, findCli, listAgyModels, MAX_INSTRUCTIONS_CHARS, readInstructions, startChatRun, type ChatAgentId, type ChatRun } from './cli'

export const MAX_PROMPT_CHARS = 600_000
const MAX_RUNS = 4
const POLL_WAIT_MS = 8_000
/** A panel that stops polling (tab closed or crashed) gets its run killed. */
const IDLE_MS = 45_000

export interface ChatHandlerDeps extends AgentAskDeps {
  takeText(input: { text?: string; textId?: string }): string | undefined
  invalid(message: string): Error
  startRun?: typeof startChatRun
  find?: typeof findCli
  agyModels?: typeof listAgyModels
}

const NAMES: Record<ChatAgentId, string> = { claude: 'Claude', codex: 'Codex', antigravity: 'Antigravity' }
const AGY_CACHE_MS = 10 * 60_000
/** `agy models` asks the network, so its answer is kept for a while. */
const agyCache = new WeakMap<ChatHandlerDeps, { at: number; models: AgentModelChoice[] }>()

async function antigravityModels(deps: ChatHandlerDeps, refresh: boolean): Promise<AgentModelChoice[]> {
  const cached = agyCache.get(deps)
  if (cached && !refresh && Date.now() - cached.at < AGY_CACHE_MS) return cached.models
  const models = await (deps.agyModels ?? listAgyModels)().catch(() => [])
  if (models.length) agyCache.set(deps, { at: Date.now(), models })
  return models
}

export async function listChatAgents(
  orca: OrcaWorkerApi,
  deps: ChatHandlerDeps,
  refresh = false
): Promise<ChatAgentChoice[]> {
  // No sessionId: the CLIs run on this machine, even for a project on an SSH host.
  const { installed } = await discoverAgentTargets(orca, deps, { refresh })
  const find = deps.find ?? findCli
  return Promise.all(
    CHAT_AGENTS.map(async (id) => {
      const available = Boolean(await find(id))
      const models =
        id === 'antigravity'
          ? available
            ? await antigravityModels(deps, refresh)
            : []
          : (installed.find((a) => a.id === id)?.models ?? [])
      return { id, name: NAMES[id], available, models }
    })
  )
}

export function registerChatHandlers(
  orca: OrcaWorkerApi,
  deps: ChatHandlerDeps
): { dispose(): void; stopSession(sessionId: string): void } {
  const runs = new Map<string, { run: ChatRun; sessionId: string; seen: number }>()
  const start = deps.startRun ?? startChatRun

  const sweep = setInterval(() => {
    const now = Date.now()
    for (const [id, entry] of runs) {
      if (now - entry.seen < IDLE_MS) continue
      entry.run.stop()
      runs.delete(id)
    }
  }, 10_000)
  sweep.unref?.()

  const handles = [
    orca.panels.handle('chat.agents', async (input) => ({
      agents: await listChatAgents(orca, deps, input?.refresh === true),
      instructionsFile: Boolean(await readInstructions())
    })),

    orca.panels.handle('chat.start', async (input) => {
      const prompt = deps.takeText(input ?? {})
      const agent = input?.agent as ChatAgentId
      if (!CHAT_AGENTS.includes(agent)) throw deps.invalid('Unknown agent.')
      if (typeof prompt !== 'string' || !prompt.trim() || prompt.length > MAX_PROMPT_CHARS) {
        throw deps.invalid('The message is empty or too large.')
      }
      const instructions = (input.instructions && deps.takeText(input.instructions)) || ''
      if (instructions.length > MAX_INSTRUCTIONS_CHARS) throw deps.invalid('The writing instructions are too long.')
      const model = input.model ?? ''
      const effort = input.effort ?? ''
      const choice = (await listChatAgents(orca, deps)).find((a) => a.id === agent)
      // Listed ids are already sanitized (no leading "-"), so membership is the whole check.
      const listed = choice?.models.find((m) => m.id === model)
      if (model !== '' && !listed) throw deps.invalid('Unknown model.')
      if (effort !== '' && !listed?.efforts.some((e) => e.value === effort)) throw deps.invalid('Unknown effort.')
      if ([...runs.values()].filter((e) => !e.run.done).length >= MAX_RUNS) {
        throw deps.invalid('Too many replies are running; stop one first.')
      }
      const runId = randomUUID()
      runs.set(runId, {
        run: start(
          // Antigravity names the effort inside the model id.
          agent === 'antigravity'
            ? { agent, model: agyModelId(listed, effort), effort: '', prompt, instructions }
            : { agent, model, effort, prompt, instructions }
        ),
        sessionId: typeof input.sessionId === 'string' ? input.sessionId : '',
        seen: Date.now()
      })
      return { runId }
    }),

    orca.panels.handle('chat.poll', async (input) => {
      const entry = runs.get(input?.runId)
      if (!entry) return { text: '', next: 0, done: true, error: { code: 'stopped' as const, message: '' } }
      const { run } = entry
      const from = Number.isInteger(input.from) && input.from >= 0 ? input.from : 0
      entry.seen = Date.now()
      const deadline = Date.now() + POLL_WAIT_MS
      while (!run.done && run.text.length <= from && Date.now() < deadline) {
        let t: ReturnType<typeof setTimeout> | undefined
        await Promise.race([run.changed(), new Promise((r) => (t = setTimeout(r, deadline - Date.now())))])
        clearTimeout(t)
      }
      // Batch tokens so a fast stream does not cost one request each.
      if (!run.done) await new Promise((r) => setTimeout(r, 50))
      entry.seen = Date.now()
      const text = run.text.slice(from)
      if (run.done) runs.delete(input.runId)
      return {
        text,
        next: run.text.length,
        done: run.done,
        ...(run.error ? { error: run.error } : {}),
        ...(run.tokens ? { tokens: run.tokens } : {})
      }
    }),

    orca.panels.handle('chat.stop', async (input) => {
      runs.get(input?.runId)?.run.stop()
      return { ok: true as const }
    })
  ]

  const stopWhere = (match: (sessionId: string) => boolean) => {
    for (const [id, entry] of runs) {
      if (!match(entry.sessionId)) continue
      entry.run.stop()
      runs.delete(id)
    }
  }

  return {
    stopSession: (sessionId) => stopWhere((s) => s === sessionId),
    dispose() {
      clearInterval(sweep)
      stopWhere(() => true)
      for (const h of handles) h.dispose()
    }
  }
}
