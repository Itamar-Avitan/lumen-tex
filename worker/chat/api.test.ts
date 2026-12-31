// The API providers against a local mock server. No real provider, key or network is ever used.
import assert from 'node:assert/strict'
import * as http from 'node:http'
import { after, test } from 'node:test'
import { mockHost } from 'orca/testing'
import { API_AGENTS, apiRequest, listApiModels, redactKey, startApiRun, type ApiAgentId, type ApiRunInput } from './api'
import type { ChatRun } from './cli'
import { registerChatHandlers } from './register'

const KEY = 'sk-mock-not-a-real-key-000'
const seen: Array<{ url: string; method: string; headers: http.IncomingHttpHeaders; body: string }> = []
let answer: (req: http.IncomingMessage, res: http.ServerResponse) => void = (_req, res) => res.end()
const server = http.createServer((req, res) => {
  let body = ''
  req.on('data', (d) => (body += d))
  req.on('end', () => {
    seen.push({ url: req.url!, method: req.method!, headers: req.headers, body })
    answer(req, res)
  })
})
await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
const local = `http://127.0.0.1:${(server.address() as { port: number }).port}`
after(() => {
  server.closeAllConnections()
  server.close()
})

const hosts: string[] = []
/** The product code asks for the real host; the test records it and sends the request to the mock instead. */
const mockFetch: typeof fetch = (url, init) => {
  const real = new URL(String(url))
  hosts.push(real.origin)
  assert.equal(init?.redirect, 'error')
  return fetch(`${local}${real.pathname}${real.search}`, init)
}

const sse = (...events: unknown[]) => events.map((e) => `data: ${typeof e === 'string' ? e : JSON.stringify(e)}\n\n`).join('')
const ndjson = (...events: unknown[]) => events.map((e) => `${JSON.stringify(e)}\n`).join('')
const send = (body: string, status = 200) => {
  answer = (_req, res) => {
    res.statusCode = status
    res.end(body)
  }
}
const finished = async (run: ChatRun) => {
  while (!run.done) await run.changed()
  return run
}
const base = { model: { id: 'm', label: 'm', efforts: [] }, effort: '', system: 'sys', prompt: 'hi', fetch: mockFetch }
const go = (agent: ApiAgentId, more: Partial<ApiRunInput> = {}) => startApiRun({ ...base, agent, key: agent === 'ollama' ? '' : KEY, ...more })

const HOST: Record<ApiAgentId, string> = {
  'anthropic-api': 'https://api.anthropic.com',
  'openai-api': 'https://api.openai.com',
  'gemini-api': 'https://generativelanguage.googleapis.com',
  'openrouter-api': 'https://openrouter.ai',
  ollama: 'http://127.0.0.1:11434'
}
/** A full reply "ab" with 7 tokens in and 2 out, as each provider streams it, and a truncated one. */
const STREAMS: Record<ApiAgentId, { ok: string; cut: string }> = {
  'anthropic-api': {
    ok: sse(
      { type: 'message_start', message: { usage: { input_tokens: 4, cache_read_input_tokens: 3 } } },
      { type: 'content_block_delta', delta: { type: 'thinking_delta', thinking: 'no' } },
      { type: 'content_block_delta', delta: { type: 'text_delta', text: 'a' } },
      { type: 'content_block_delta', delta: { type: 'text_delta', text: 'b' } },
      { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 2 } },
      { type: 'message_stop' }
    ),
    cut: sse({ type: 'message_delta', delta: { stop_reason: 'max_tokens' }, usage: { output_tokens: 2 } }, { type: 'message_stop' })
  },
  'openai-api': {
    ok: sse(
      { type: 'response.output_text.delta', delta: 'a' },
      { type: 'response.output_text.delta', delta: 'b' },
      { type: 'response.completed', response: { usage: { input_tokens: 7, output_tokens: 2 } } }
    ),
    cut: sse({ type: 'response.incomplete', response: { incomplete_details: { reason: 'max_output_tokens' } } })
  },
  'gemini-api': {
    ok: sse(
      { candidates: [{ content: { parts: [{ text: 'no', thought: true }, { text: 'a' }] } }] },
      { candidates: [{ content: { parts: [{ text: 'b' }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 7, candidatesTokenCount: 2 } }
    ),
    cut: sse({ candidates: [{ finishReason: 'MAX_TOKENS' }] })
  },
  'openrouter-api': {
    ok: `: OPENROUTER PROCESSING\n\n${sse(
      { choices: [{ delta: { content: 'a' } }] },
      { choices: [{ delta: { content: 'b' }, finish_reason: 'stop' }] },
      { choices: [], usage: { prompt_tokens: 7, completion_tokens: 2 } },
      '[DONE]'
    )}`,
    cut: sse({ choices: [{ delta: {}, finish_reason: 'length' }] }, '[DONE]')
  },
  ollama: {
    ok: ndjson({ message: { thinking: 'no', content: '' } }, { message: { content: 'ab' } }, { done: true, done_reason: 'stop', prompt_eval_count: 7, eval_count: 2 }),
    cut: ndjson({ done: true, done_reason: 'length' })
  }
}

test('every provider streams to its own fixed host, with the key in a header only', async () => {
  for (const agent of API_AGENTS) {
    seen.length = hosts.length = 0
    send(STREAMS[agent].ok)
    const run = await finished(go(agent))
    assert.equal(run.error, null, agent)
    assert.equal(run.text, 'ab', agent)
    assert.deepEqual(run.tokens, { input: 7, output: 2 }, agent)
    assert.deepEqual(hosts, [HOST[agent]])
    const [{ url, body, headers }] = seen
    assert.ok(!url.includes(KEY) && !body.includes(KEY), `${agent}: key outside the headers`)
    assert.equal(JSON.stringify(headers).includes(KEY), agent !== 'ollama', agent)
    send(STREAMS[agent].cut)
    assert.equal((await finished(go(agent))).error?.code, 'too_large', `${agent}: a truncated reply is not a finished one`)
    send('')
    assert.equal((await finished(go(agent))).error?.code, 'failed', `${agent}: a stream that just ends`)
  }
})

test('OpenRouter finishes only after "stop"', async () => {
  const end = async (...events: unknown[]) => {
    send(sse({ choices: [{ delta: { content: 'half' } }] }, ...events, '[DONE]'))
    return (await finished(go('openrouter-api'))).error?.code
  }
  assert.equal(await end({ choices: [{ delta: {}, finish_reason: 'stop' }] }), undefined)
  assert.equal(await end({ choices: [{ delta: {}, finish_reason: 'length' }] }), 'too_large')
  assert.equal(await end({ choices: [{ delta: {}, finish_reason: 'content_filter' }] }), 'failed')
  assert.equal(await end({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] }), 'failed')
  assert.equal(await end(), 'failed', 'no reason at all')
})

test('a long stream of heavy events is not cut at the list cap', async () => {
  const event = { type: 'response.output_text.delta', delta: 'a', padding: 'x'.repeat(1000) }
  send(sse(...Array.from({ length: 9000 }, () => event), { type: 'response.completed', response: {} }))
  const run = await finished(go('openai-api'))
  assert.deepEqual([run.error, run.text.length], [null, 9000])
})

test('only 401 means a bad key, and a key is redacted before the message is cut', async () => {
  send(JSON.stringify({ error: { message: 'Input was flagged' } }), 403)
  assert.deepEqual((await finished(go('openrouter-api'))).error, { code: 'failed', message: 'HTTP 403: Input was flagged' })
  const odd = 'zz_mock_key_without_a_known_prefix'
  for (const agent of ['anthropic-api', 'openrouter-api'] as const) {
    send(sse({ type: 'error', error: { message: `${'y'.repeat(590)} ${odd}` } }))
    assert.ok(!(await finished(go(agent, { key: odd }))).error!.message.includes('zz_mock'), agent)
  }
})

test('errors never carry the key, and redirects are refused', async () => {
  send(JSON.stringify({ error: { message: `bad key ${KEY}` } }), 401)
  assert.deepEqual((await finished(go('openai-api'))).error, { code: 'bad_key', message: '' })
  send(JSON.stringify({ error: { message: `quota for ${KEY} (sk-mock-oth*******er)` } }), 429)
  const limited = (await finished(go('openai-api'))).error!
  assert.equal(limited.message, 'HTTP 429: quota for *** (***)')
  send(sse({ type: 'error', error: { message: `Overloaded ${KEY}` } }))
  assert.equal((await finished(go('anthropic-api'))).error?.message, 'Overloaded ***')
  assert.equal(redactKey('x AIzaSyNotReal123 y', ''), 'x *** y')
  seen.length = 0
  answer = (_req, res) => {
    res.writeHead(302, { location: `${local}/stolen` })
    res.end()
  }
  const moved = (await finished(go('anthropic-api'))).error!
  assert.equal(moved.code, 'failed')
  assert.deepEqual(seen.map((r) => r.url), ['/v1/messages'], 'the redirect was not followed')
  // A pasted key with a line break would otherwise be quoted by fetch's own error.
  seen.length = 0
  const odd = (await finished(go('openai-api', { key: 'abc\ndef' }))).error!
  assert.deepEqual([odd.code, odd.message, seen.length], ['bad_key', '', 0])
})

test('Stop and silence end a request', async () => {
  answer = (_req, res) => void res.write(sse({ choices: [{ delta: { content: 'a' } }] }))
  const run = go('openrouter-api')
  while (!run.text) await run.changed()
  run.stop()
  assert.deepEqual([run.done, run.error?.code, run.text], [true, 'stopped', 'a'])
  answer = () => {}
  assert.equal((await finished(go('openrouter-api', { idleMs: 200 }))).error?.code, 'timeout')
  for (let i = 0; i < 40; i += 1) go('openrouter-api').stop()
})

test('model lists come from the provider, with effort only where it says so', async () => {
  const lists: Record<string, unknown> = {
    '/v1/models?limit=1000': {
      data: [{ id: 'claude-a', display_name: 'A', max_tokens: 200_000, capabilities: { effort: { supported: true, low: { supported: true }, max: { supported: false }, high: { supported: true } } } }],
      has_more: true,
      last_id: 'claude-a'
    },
    '/v1/models?limit=1000&after_id=claude-a': { data: [{ id: 'claude-b' }], has_more: false },
    '/v1/models': { data: [{ id: 'gpt-old', created: 1 }, { id: 'text-embedding-9', created: 3 }, { id: 'gpt-new', created: 2 }, { id: '-bad', created: 9 }] },
    '/v1beta/models?pageSize=1000': {
      models: [{ name: 'models/gemini-x', displayName: 'X', supportedGenerationMethods: ['generateContent'] }, { name: 'models/embed', supportedGenerationMethods: ['embedContent'] }]
    },
    '/api/v1/models': { data: [{ id: 'v/a', name: 'A', reasoning: { supported_efforts: null } }, { id: 'v/b:free' }] },
    '/api/tags': { models: [{ name: 'llama:8b' }, { name: 'embed:latest' }] }
  }
  answer = (req, res) => {
    const asked = seen.at(-1)!.body
    if (req.url === '/api/show') {
      res.end(JSON.stringify(asked.includes('embed') ? { capabilities: ['embedding'] } : { capabilities: ['completion'], thinking: { values: [false, true, 'high'] }, model_info: { 'llama.context_length': 8192 } }))
    } else res.end(JSON.stringify(lists[req.url!] ?? {}))
  }
  const list = async (agent: ApiAgentId) => (await listApiModels(agent, KEY, mockFetch)).map((m) => [m.id, m.efforts.map((e) => e.value).join()])
  assert.deepEqual(await list('anthropic-api'), [['claude-a', 'low,high'], ['claude-b', '']])
  assert.deepEqual(await list('openai-api'), [['gpt-new', ''], ['gpt-old', '']])
  assert.deepEqual(await list('gemini-api'), [['gemini-x', '']])
  assert.deepEqual(await list('openrouter-api'), [['v/a', 'high,medium,low'], ['v/b:free', '']])
  assert.deepEqual(await list('ollama'), [['llama:8b', 'high']])
})

test('effort and limits reach the request only where the API takes them', () => {
  const model = { id: 'm', label: 'm', efforts: [], maxTokens: 500_000, contextTokens: 8192 }
  const body = (agent: ApiAgentId, effort: string) => apiRequest({ agent, model, effort, system: 's', prompt: 'p'.repeat(60_000) }).body as any
  assert.equal(body('anthropic-api', 'low').output_config.effort, 'low')
  assert.equal(body('anthropic-api', '').output_config, undefined)
  assert.equal(body('anthropic-api', '').max_tokens, 64_000)
  assert.equal(body('openrouter-api', 'high').reasoning.effort, 'high')
  assert.equal(body('openai-api', '').store, false)
  assert.deepEqual([body('ollama', 'high').think, body('ollama', 'high').truncate, body('ollama', '').options.num_ctx], ['high', false, 8192])
  assert.equal(body('ollama', '').shift, false)
})

test('chat.start needs a stored key and a listed model, and nothing returns the key', async () => {
  answer = (req, res) => res.end(req.url === '/api/v1/models' ? JSON.stringify({ data: [{ id: 'v/a' }] }) : STREAMS['openrouter-api'].ok)
  const handlers = new Map<string, (i: any) => Promise<any>>()
  const host = { ...mockHost(), secrets: { get: async (k: string) => (k === 'api_key_openrouter-api' ? KEY : null) } }
  const chat = registerChatHandlers(
    { ...host, panels: { handle: (n: string, h: any) => (handlers.set(n, h), { dispose() {} }), post() {} }, host: { has: () => false, call: async () => null } } as never,
    {
      resolveSessionWorkspace: async () => null,
      takeText: (i) => i.text,
      invalid: (m) => new Error(m),
      execOrcaCli: async () => ({ agents: [] }),
      find: async () => null,
      fetch: (url, init) => (String(url).startsWith('http://127.0.0.1:11434') ? Promise.reject(new TypeError('fetch failed')) : mockFetch(url, init))
    }
  )
  const start = handlers.get('chat.start')!
  const ok = { agent: 'openrouter-api', model: 'v/a', effort: '', text: 'hi', sessionId: 's' }
  for (const bad of [{ agent: 'openai-api' }, { model: '' }, { model: 'v/z' }, { effort: 'low' }, { agent: 'ollama' }]) {
    await assert.rejects(start({ ...ok, ...bad }), JSON.stringify(bad))
  }
  hosts.length = 0
  const { runId } = await start(ok)
  assert.ok(hosts.every((h) => h === HOST['openrouter-api']), 'only the chosen provider is asked')
  let reply = await handlers.get('chat.poll')!({ runId, from: 0 })
  while (!reply.done) reply = await handlers.get('chat.poll')!({ runId, from: 0 })
  assert.equal(reply.text, 'ab')
  const listed = await handlers.get('chat.agents')!({})
  const by = (id: string) => listed.agents.find((a: any) => a.id === id)
  assert.deepEqual([by('openrouter-api').hasKey, by('openrouter-api').available], [true, true])
  assert.deepEqual([by('openai-api').hasKey, by('openai-api').available], [false, false])
  assert.equal(by('ollama').available, false)
  assert.ok(!JSON.stringify([listed, reply]).includes(KEY))
  chat.dispose()
})
