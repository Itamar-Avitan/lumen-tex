// Chat mode RPCs: chat.agents, chat.start, chat.poll (long poll), chat.stop.
import { randomUUID } from 'node:crypto'
import type { OrcaWorkerApi } from 'orca/worker'
import type { AgentModelChoice, ChatAgentChoice } from '../../src/protocol'
import { discoverAgentTargets, type AgentAskDeps } from '../agent/ask'
import { agyModelId } from './agy'
import { API_AGENTS, API_NAMES, ApiError, listApiModels, secretKey, startApiRun, type ApiAgentId, type ApiModel } from './api'
import {
  CHAT_AGENTS,
  combineInstructions,
  findCli,
  listAgyModels,
  MAX_INSTRUCTIONS_CHARS,
  readInstructions,
  startChatRun,
  systemPrompt,
  type ChatAgentId,
  type ChatRun
} from './cli'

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
  /** Tests point the providers at a local mock server with this. */
  fetch?: typeof fetch
}

const NAMES: Record<ChatAgentId, string> = { claude: 'Claude', codex: 'Codex', antigravity: 'Antigravity' }
/** Model lists ask the network, so they are kept for a while, and failures briefly. */
const CACHE_MS = 10 * 60_000
const FAILED_CACHE_MS = 30_000
interface Listed {
  at: number
  models: ApiModel[]
  error?: 'bad_key' | 'failed'
}
const cache = new WeakMap<ChatHandlerDeps, Map<string, Listed>>()

async function cached(deps: ChatHandlerDeps, id: string, refresh: boolean, list: () => Promise<ApiModel[]>): Promise<Listed> {
  let byId = cache.get(deps)
  if (!byId) cache.set(deps, (byId = new Map()))
  const hit = byId.get(id)
  if (hit && !refresh && Date.now() - hit.at < (hit.models.length ? CACHE_MS : FAILED_CACHE_MS)) return hit
  let entry: Listed
  try {
    entry = { at: Date.now(), models: await list() }
  } catch (err) {
    entry = { at: Date.now(), models: [], error: err instanceof ApiError && err.code === 'bad_key' ? 'bad_key' : 'failed' }
  }
  byId.set(id, entry)
  return entry
}

const isApi = (id: unknown): id is ApiAgentId => API_AGENTS.includes(id as ApiAgentId)

async function apiKey(orca: OrcaWorkerApi, id: ApiAgentId): Promise<string> {
  if (id === 'ollama') return ''
  return (await orca.secrets.get(secretKey(id)).catch(() => null)) ?? ''
}

async function apiChoice(orca: OrcaWorkerApi, deps: ChatHandlerDeps, id: ApiAgentId, refresh: boolean) {
  const key = await apiKey(orca, id)
  const hasKey = Boolean(key)
  const base = { id, name: API_NAMES[id], api: true, hasKey }
  if (id !== 'ollama' && !hasKey) return { ...base, available: false, models: [] as ApiModel[] }
  const listed = await cached(deps, id, refresh, () => listApiModels(id, key, deps.fetch))
  // Ollama needs no key: it is there when its local server answers.
  const available = id === 'ollama' ? !listed.error : true
  return { ...base, available, models: listed.models, ...(listed.error && id !== 'ollama' ? { error: listed.error } : {}) }
}

async function cliChoice(orca: OrcaWorkerApi, deps: ChatHandlerDeps, id: ChatAgentId, refresh: boolean) {
  const available = Boolean(await (deps.find ?? findCli)(id))
  let models: AgentModelChoice[] = []
  if (id !== 'antigravity') {
    // No sessionId: the CLIs run on this machine, even for a project on an SSH host.
    models = (await discoverAgentTargets(orca, deps, { refresh })).installed.find((a) => a.id === id)?.models ?? []
  } else if (available) {
    models = (await cached(deps, id, refresh, () => (deps.agyModels ?? listAgyModels)())).models
  }
  return { id, name: NAMES[id], available, models }
}

export async function listChatAgents(
  orca: OrcaWorkerApi,
  deps: ChatHandlerDeps,
  refresh = false
): Promise<ChatAgentChoice[]> {
  return Promise.all([
    ...CHAT_AGENTS.map((id) => cliChoice(orca, deps, id, refresh)),
    ...API_AGENTS.map((id) => apiChoice(orca, deps, id, refresh))
  ])
}

export function registerChatHandlers(
  orca: OrcaWorkerApi,
  deps: ChatHandlerDeps
): { dispose(): void; stopSession(sessionId: string): void } {
  const runs = new Map<string, { run: ChatRun; sessionId: string; seen: number }>()
  const start = deps.startRun ?? startChatRun

  /** A run whose process is still alive stays listed, so `dispose` can kill it. */
  function forget(id: string): void {
    const exited = runs.get(id)?.run.exited
    if (exited) void exited.then(() => runs.delete(id))
    else runs.delete(id)
  }

  const sweep = setInterval(() => {
    const now = Date.now()
    for (const [id, entry] of runs) {
      if (now - entry.seen < IDLE_MS) continue
      entry.run.stop()
      forget(id)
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
      const agent = input?.agent as ChatAgentId | ApiAgentId
      if (!CHAT_AGENTS.includes(agent as ChatAgentId) && !isApi(agent)) throw deps.invalid('Unknown agent.')
      if (typeof prompt !== 'string' || !prompt.trim() || prompt.length > MAX_PROMPT_CHARS) {
        throw deps.invalid('The message is empty or too large.')
      }
      const instructions = (input.instructions && deps.takeText(input.instructions)) || ''
      if (instructions.length > MAX_INSTRUCTIONS_CHARS) throw deps.invalid('The writing instructions are too long.')
      const model = input.model ?? ''
      const effort = input.effort ?? ''
      // Only the chosen provider is asked, so a slow one does not hold up the others.
      const choice = isApi(agent) ? await apiChoice(orca, deps, agent, false) : await cliChoice(orca, deps, agent, false)
      // Listed ids are already sanitized (no leading "-"), so membership is the whole check.
      const listed = choice.models.find((m) => m.id === model)
      if (model !== '' && !listed) throw deps.invalid('Unknown model.')
      if (effort !== '' && !listed?.efforts.some((e) => e.value === effort)) throw deps.invalid('Unknown effort.')
      if ([...runs.values()].filter((e) => !e.run.done).length >= MAX_RUNS) {
        throw deps.invalid('Too many replies are running; stop one first.')
      }
      let run: ChatRun
      if (isApi(agent)) {
        const key = await apiKey(orca, agent)
        const error = (choice as { error?: string }).error
        if (agent !== 'ollama' && !key) throw deps.invalid(`Add an API key for ${API_NAMES[agent]} first.`)
        if (error === 'bad_key') throw deps.invalid(`${API_NAMES[agent]} refused the API key. Replace it in the key editor.`)
        if (!listed) {
          throw deps.invalid(choice.models.length ? 'Choose a model.' : `${API_NAMES[agent]} gave no model list. Try again, or check that it is running.`)
        }
        const system = systemPrompt(combineInstructions(await readInstructions(), instructions))
        run = startApiRun({ agent, model: listed, effort, key, system, prompt, fetch: deps.fetch })
      } else {
        // Antigravity names the effort inside the model id.
        run = start(
          agent === 'antigravity'
            ? { agent, model: agyModelId(listed, effort), effort: '', prompt, instructions }
            : { agent, model, effort, prompt, instructions }
        )
      }
      const runId = randomUUID()
      runs.set(runId, {
        run,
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
      if (run.done) forget(input.runId)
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

  const stopWhere = (match: (sessionId: string) => boolean, now = false) => {
    for (const [id, entry] of runs) {
      if (!match(entry.sessionId)) continue
      entry.run.stop(now)
      if (now) runs.delete(id)
      else forget(id)
    }
  }

  return {
    stopSession: (sessionId) => stopWhere((s) => s === sessionId),
    dispose() {
      clearInterval(sweep)
      stopWhere(() => true, true)
      for (const h of handles) h.dispose()
    }
  }
}
