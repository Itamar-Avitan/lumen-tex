// The Assistant with your own API key (or a local Ollama): plain `fetch`, one fixed host per provider,
// the key in a header only, redirects refused. No key ever reaches a log, an error or the editor.
import type { AgentModelChoice } from '../../src/protocol'
import { createRun, errorFrom, MAX_STDOUT_BYTES, type ChatErrorCode, type ChatEvent, type ChatRun } from './cli'

export type ApiAgentId = 'anthropic-api' | 'openai-api' | 'gemini-api' | 'openrouter-api' | 'ollama'
export const API_AGENTS: readonly ApiAgentId[] = ['anthropic-api', 'openai-api', 'gemini-api', 'openrouter-api', 'ollama']
export const API_NAMES: Record<ApiAgentId, string> = {
  'anthropic-api': 'Anthropic API',
  'openai-api': 'OpenAI API',
  'gemini-api': 'Gemini API',
  'openrouter-api': 'OpenRouter',
  ollama: 'Ollama (local)'
}
/** Fixed: there is deliberately no way to point a key somewhere else. */
const HOSTS: Record<ApiAgentId, string> = {
  'anthropic-api': 'https://api.anthropic.com',
  'openai-api': 'https://api.openai.com',
  'gemini-api': 'https://generativelanguage.googleapis.com',
  'openrouter-api': 'https://openrouter.ai',
  ollama: 'http://127.0.0.1:11434'
}

/** The Orca secrets entry; the editor writes and deletes it, only this worker reads it. */
export const secretKey = (agent: ApiAgentId) => `api_key_${agent}`

export interface ApiModel extends AgentModelChoice {
  maxTokens?: number
  contextTokens?: number
}

export class ApiError extends Error {
  readonly code: ChatErrorCode

  constructor(code: ChatErrorCode, message: string) {
    super(message)
    this.code = code
  }
}

const LIST_TIMEOUT_MS = 15_000
/** Keeps `chat.agents` under the 1 MiB response cap with every provider listed. */
const MAX_MODELS = 600
/** A reply's events weigh far more than its text (and its reasoning is streamed too); MAX_REPLY_CHARS bounds what is kept. */
const MAX_STREAM_BYTES = 64 * 1024 * 1024
const MODEL_ID = /^[A-Za-z0-9~][A-Za-z0-9._:/@~-]{0,199}$/

/** Providers may echo a key, whole or shortened, in an error. */
export function redactKey(message: string, key: string): string {
  const out = key ? message.split(key).join('***') : message
  return out.replace(/(sk-|AIza)[A-Za-z0-9_*.-]{4,}/g, '***').slice(0, 600)
}

function headers(agent: ApiAgentId, key: string): Record<string, string> {
  // A value with other characters would make fetch throw an error that quotes it.
  if (agent !== 'ollama' && !/^[\x21-\x7e]{1,500}$/.test(key)) throw new ApiError('bad_key', '')
  const json = { 'content-type': 'application/json' }
  if (agent === 'anthropic-api') return { ...json, 'x-api-key': key, 'anthropic-version': '2026-10-21' }
  if (agent === 'gemini-api') return { ...json, 'x-goog-api-key': key }
  if (agent === 'ollama') return json
  return { ...json, authorization: `Bearer ${key}` }
}

async function* lines(res: Response, cap = MAX_STDOUT_BYTES): AsyncGenerator<string> {
  const decoder = new TextDecoder()
  let rest = ''
  let bytes = 0
  for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
    bytes += chunk.byteLength
    if (bytes > cap) throw new ApiError('too_large', '')
    const parts = (rest + decoder.decode(chunk, { stream: true })).split('\n')
    rest = parts.pop()!
    // One endless line would be copied again for every chunk.
    if (rest.length > MAX_STDOUT_BYTES) throw new ApiError('too_large', '')
    yield* parts
  }
  if (rest) yield rest
}

async function text(res: Response): Promise<string> {
  const out: string[] = []
  for await (const line of lines(res)) out.push(line)
  return out.join('\n')
}

async function request(
  fetcher: typeof fetch,
  agent: ApiAgentId,
  key: string,
  route: string,
  signal: AbortSignal,
  body?: unknown
): Promise<Response> {
  const init = { headers: headers(agent, key), signal, redirect: 'error' as const }
  let res: Response
  try {
    res = await fetcher(`${HOSTS[agent]}${route}`, body === undefined ? init : { ...init, method: 'POST', body: JSON.stringify(body) })
  } catch (err) {
    const why = (err as { cause?: { message?: string } }).cause?.message ?? (err as Error).message
    throw new ApiError('failed', redactKey(`${API_NAMES[agent]} could not be reached: ${why}`, key))
  }
  if (res.ok) return res
  const raw = (await text(res).catch(() => '')).slice(0, 4000)
  // 403 is also flagged input, region or permission: its own message says which.
  if (res.status === 401) throw new ApiError('bad_key', '')
  let detail = raw
  try {
    const parsed = JSON.parse(raw)
    detail = String(parsed?.error?.message ?? parsed?.error ?? raw)
  } catch {
    // Not JSON: the text itself.
  }
  throw new ApiError('failed', redactKey(`HTTP ${res.status}: ${detail}`, key))
}

// ------------------------------------------------------------------ model lists, as each provider reports them

type Json = Record<string, any>
const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max']
const levels = (values: unknown): AgentModelChoice['efforts'] =>
  (Array.isArray(values) ? values : [])
    .filter((v): v is string => typeof v === 'string' && /^[a-z]{1,20}$/.test(v) && v !== 'none')
    .map((v) => ({ value: v, label: v }))
/** OpenAI's list does not say what a model does, so ids of other kinds are left out by name. */
const NOT_CHAT = /embed|tts|whisper|audio|realtime|image|moderation|transcribe|dall-e|sora|search|davinci|babbage/i

export async function listApiModels(agent: ApiAgentId, key: string, fetcher: typeof fetch = fetch): Promise<ApiModel[]> {
  const signal = AbortSignal.timeout(LIST_TIMEOUT_MS)
  const get = async (route: string, body?: unknown): Promise<Json> => {
    const res = await request(fetcher, agent, key, route, signal, body)
    try {
      return JSON.parse(await text(res)) as Json
    } catch {
      throw new ApiError('failed', `${API_NAMES[agent]} sent an unreadable model list.`)
    }
  }
  const list = (value: unknown): Json[] => (Array.isArray(value) ? value : [])
  let out: ApiModel[] = []
  if (agent === 'anthropic-api') {
    let after = ''
    for (let page = 0; page < 10; page += 1) {
      const res = await get(`/v1/models?limit=1000${after ? `&after_id=${encodeURIComponent(after)}` : ''}`)
      for (const m of list(res.data)) {
        const effort = m.capabilities?.effort
        out.push({
          id: m.id,
          label: m.display_name || m.id,
          efforts: effort?.supported ? levels(EFFORTS.filter((l) => effort[l]?.supported)) : [],
          maxTokens: Number(m.max_tokens) || undefined
        })
      }
      if (!res.has_more || !res.last_id) break
      after = String(res.last_id)
    }
  } else if (agent === 'openai-api') {
    out = list((await get('/v1/models')).data)
      .filter((m) => typeof m.id === 'string' && !NOT_CHAT.test(m.id))
      .sort((a, b) => (Number(b.created) || 0) - (Number(a.created) || 0))
      .map((m) => ({ id: m.id, label: m.id, efforts: [] }))
  } else if (agent === 'gemini-api') {
    let token = ''
    for (let page = 0; page < 10; page += 1) {
      const res = await get(`/v1beta/models?pageSize=1000${token ? `&pageToken=${encodeURIComponent(token)}` : ''}`)
      for (const m of list(res.models)) {
        if (!list(m.supportedGenerationMethods).includes('generateContent' as never)) continue
        const id = String(m.name ?? '').replace(/^models\//, '')
        out.push({ id, label: m.displayName || id, efforts: [] })
      }
      if (!res.nextPageToken) break
      token = String(res.nextPageToken)
    }
  } else if (agent === 'openrouter-api') {
    out = list((await get('/api/v1/models')).data)
      .filter((m) => m.architecture?.output_modalities?.includes('text') ?? true)
      .map((m) => ({
        id: m.id,
        label: m.name || m.id,
        // `null` means every gateway level is accepted; omitted means none.
        efforts: m.reasoning ? levels(m.reasoning.supported_efforts === null ? ['high', 'medium', 'low'] : m.reasoning.supported_efforts) : []
      }))
  } else {
    const tags = list((await get('/api/tags')).models).slice(0, 50)
    const shown = await Promise.all(
      tags.map(async (m): Promise<ApiModel | null> => {
        const id = String(m.name ?? m.model ?? '')
        const info = await get('/api/show', { model: id }).catch(() => ({}) as Json)
        if (Array.isArray(info.capabilities) && !info.capabilities.includes('completion')) return null
        const context = Object.entries(info.model_info ?? {}).find(([k]) => k.endsWith('.context_length'))?.[1]
        return { id, label: id, efforts: levels(info.thinking?.values), contextTokens: Number(context) || undefined }
      })
    )
    out = shown.filter((m): m is ApiModel => m !== null)
  }
  return out.filter((m) => typeof m.id === 'string' && MODEL_ID.test(m.id)).slice(0, MAX_MODELS)
}

// ------------------------------------------------------------------ the request and its stream

export interface ApiRunInput {
  agent: ApiAgentId
  model: ApiModel
  effort: string
  key: string
  system: string
  prompt: string
  fetch?: typeof fetch
  idleMs?: number
  maxMs?: number
}

export function apiRequest(input: Omit<ApiRunInput, 'key' | 'fetch'>): { route: string; body: unknown } {
  const { agent, effort, system, prompt } = input
  const model = input.model.id
  const messages = [
    { role: 'system', content: system },
    { role: 'user', content: prompt }
  ]
  if (agent === 'anthropic-api') {
    return {
      route: '/v1/messages',
      body: {
        model,
        max_tokens: Math.min(input.model.maxTokens ?? 8192, 64_000),
        system,
        messages: [{ role: 'user', content: prompt }],
        stream: true,
        ...(effort ? { output_config: { effort } } : {})
      }
    }
  }
  if (agent === 'openai-api') {
    return { route: '/v1/responses', body: { model, instructions: system, input: prompt, stream: true, store: false } }
  }
  if (agent === 'gemini-api') {
    return {
      route: `/v1beta/models/${encodeURIComponent(model)}:streamGenerateContent?alt=sse`,
      body: { systemInstruction: { parts: [{ text: system }] }, contents: [{ role: 'user', parts: [{ text: prompt }] }] }
    }
  }
  if (agent === 'openrouter-api') {
    return { route: '/api/v1/chat/completions', body: { model, messages, stream: true, ...(effort ? { reasoning: { effort } } : {}) } }
  }
  // Ollama cuts a long prompt silently unless told not to, so ask for a window that holds it.
  const wanted = Math.ceil((system.length + prompt.length) / 3 / 4096 + 1) * 4096
  return {
    route: '/api/chat',
    body: {
      model,
      messages,
      stream: true,
      truncate: false,
      // Nor may it drop the start when the window fills while it writes.
      shift: false,
      options: { num_ctx: Math.min(wanted, input.model.contextTokens ?? wanted) },
      ...(effort ? { think: effort } : {})
    }
  }
}

const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0)
const written = (value: unknown): ChatEvent[] => (typeof value === 'string' && value ? [{ type: 'text', text: value }] : [])
const tokens = (input: unknown, output: unknown): ChatEvent => ({ type: 'tokens', input: num(input), output: num(output) })
const fail = (code: ChatErrorCode, message = ''): ChatEvent => ({ type: 'error', code, message })
const DONE: ChatEvent = { type: 'done' }

/** One parsed stream line to events. A reply that was cut short ends as an error, so it is never applied. */
export function createApiParser(agent: ApiAgentId, key = ''): (json: Json) => ChatEvent[] {
  let input = 0
  let stopped = false
  // Redacted before errorFrom cuts it, so a key is never left half.
  const error = (message: unknown) => errorFrom(redactKey(String(message), key))
  return (j) => {
    if (j.error && agent !== 'openai-api') return [error(j.error.message ?? j.error)]
    if (agent === 'anthropic-api') {
      if (j.type === 'message_start') {
        const u = j.message?.usage ?? {}
        input = num(u.input_tokens) + num(u.cache_creation_input_tokens) + num(u.cache_read_input_tokens)
      }
      if (j.type === 'content_block_delta' && j.delta?.type === 'text_delta') return written(j.delta.text)
      if (j.type === 'message_delta') {
        const why = j.delta?.stop_reason
        return [
          tokens(input, j.usage?.output_tokens),
          ...(why === 'max_tokens' || why === 'model_context_window_exceeded' ? [fail('too_large')] : []),
          ...(why === 'refusal' ? [fail('failed', 'The model declined to answer.')] : [])
        ]
      }
      return j.type === 'message_stop' ? [DONE] : []
    }
    if (agent === 'openai-api') {
      if (j.type === 'response.output_text.delta' || j.type === 'response.refusal.delta') return written(j.delta)
      if (j.type === 'response.completed') return [tokens(j.response?.usage?.input_tokens, j.response?.usage?.output_tokens), DONE]
      if (j.type === 'response.incomplete') {
        const why = j.response?.incomplete_details?.reason
        return [why === 'max_output_tokens' ? fail('too_large') : fail('failed', `The reply was cut off (${why}).`)]
      }
      if (j.type === 'response.failed') return [error(j.response?.error?.message ?? 'The request failed.')]
      return j.type === 'error' ? [error(j.message ?? j.error?.message ?? 'The request failed.')] : []
    }
    if (agent === 'gemini-api') {
      if (j.promptFeedback?.blockReason) return [fail('failed', `Gemini blocked the request (${j.promptFeedback.blockReason}).`)]
      const candidate = j.candidates?.[0]
      const out = (candidate?.content?.parts ?? []).flatMap((p: Json) => (p.thought ? [] : written(p.text)))
      const why = candidate?.finishReason
      if (!why) return out
      const u = j.usageMetadata ?? {}
      out.push(tokens(u.promptTokenCount, num(u.candidatesTokenCount) + num(u.thoughtsTokenCount)))
      out.push(why === 'STOP' ? DONE : why === 'MAX_TOKENS' ? fail('too_large') : fail('failed', `Gemini stopped the reply (${why}).`))
      return out
    }
    if (agent === 'openrouter-api') {
      // The end marker counts only after "stop": a filtered or unexplained reply is not a finished one.
      if (j.end) return stopped ? [DONE] : []
      const choice = j.choices?.[0]
      const out = written(choice?.delta?.content)
      const why = choice?.finish_reason
      if (why === 'stop') stopped = true
      else if (why) out.push(why === 'length' ? fail('too_large') : fail('failed', `The reply was cut off (${why}).`))
      // Usage comes in the last chunk, after the finish reason.
      if (j.usage) out.push(tokens(j.usage.prompt_tokens, j.usage.completion_tokens))
      return out
    }
    const out = written(j.message?.content)
    if (j.done) {
      out.push(tokens(j.prompt_eval_count, j.eval_count))
      out.push(j.done_reason === 'length' ? fail('too_large') : DONE)
    }
    return out
  }
}

export function startApiRun(input: ApiRunInput): ChatRun {
  const controller = new AbortController()
  const handle = createRun({ idleMs: input.idleMs, maxMs: input.maxMs, onDone: () => controller.abort() })
  const { run, apply } = handle
  void (async () => {
    const { route, body } = apiRequest(input)
    const res = await request(input.fetch ?? fetch, input.agent, input.key, route, controller.signal, body)
    const parse = createApiParser(input.agent, input.key)
    for await (const raw of lines(res, MAX_STREAM_BYTES)) {
      handle.alive()
      // Server-sent events, or bare JSON lines from Ollama.
      const line = raw.startsWith('data:') ? raw.slice(5).trim() : input.agent === 'ollama' ? raw.trim() : ''
      if (!line) continue
      let value: unknown
      try {
        // OpenRouter ends with this marker rather than with an event of its own.
        value = line === '[DONE]' ? { end: true } : JSON.parse(line)
      } catch {
        continue
      }
      if (!value || typeof value !== 'object') continue
      for (const event of parse(value as Json)) {
        apply(event.type === 'error' ? { ...event, message: redactKey(event.message, input.key) } : event)
      }
      if (run.done) return
    }
    apply(fail('failed', 'The reply was cut off.'))
  })().catch((err) => {
    const code = err instanceof ApiError ? err.code : 'failed'
    apply(fail(code, redactKey(err instanceof Error ? err.message : String(err), input.key)))
  })
  return run
}
