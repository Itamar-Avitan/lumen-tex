// No model and no network: parsers run on recorded shapes, runs use a fake CLI script.
import assert from 'node:assert/strict'
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { after, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { mockHost } from 'orca/testing'
import {
  CODEX_FEATURE_FLAGS,
  claudeArgs,
  codexArgs,
  codexConfig,
  createStreamParser,
  findCli,
  startChatRun,
  stripCodexCatalog,
  type ChatAgentId,
  type ChatEvent,
  type ChatRun
} from './cli'
import { registerChatHandlers } from './register'

const here = path.dirname(fileURLToPath(import.meta.url))
const fixture = (name: string) => fs.readFile(path.join(here, 'fixtures', `${name}.jsonl`), 'utf8')
const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'lumen-chat-test-'))
after(() => fs.rm(tmp, { recursive: true, force: true }))

const REPLY = 'A tighter version — naïve:\n\n```latex replace:selection\nWe test $e^{i\\pi}$.\n```'

function parseIn(agent: ChatAgentId, raw: string, size: number): ChatEvent[] {
  const parse = createStreamParser(agent)
  const out: ChatEvent[] = []
  for (let i = 0; i < raw.length; i += size) out.push(...parse(raw.slice(i, i + size)))
  return out
}
const textOf = (events: ChatEvent[]) => events.map((e) => (e.type === 'text' ? e.text : '')).join('')

test('both parsers give the same reply however the stream is split', async () => {
  for (const agent of ['claude', 'codex'] as const) {
    const raw = await fixture(agent)
    for (const size of [1, 7, 97, raw.length]) {
      const events = parseIn(agent, raw, size)
      assert.equal(textOf(events), REPLY, `${agent} chunk ${size}`)
      assert.equal(events.at(-1)?.type, 'done')
    }
  }
  assert.deepEqual(parseIn('claude', await fixture('claude'), 4096).find((e) => e.type === 'tokens'), { type: 'tokens', input: 661, output: 24 })
})

test('parsers report errors, sign-out and any use of a tool', async () => {
  const last = async (agent: ChatAgentId, name: string) => parseIn(agent, await fixture(name), 33).at(-1) as ChatEvent & { code?: string }
  assert.equal((await last('claude', 'claude-signed-out')).code, 'signed_out')
  assert.equal((await last('codex', 'codex-bad-model')).code, 'failed')
  assert.equal((await last('codex', 'codex-tool')).code, 'unsafe')
  const init = '{"type":"system","subtype":"init","tools":["Bash"],"mcp_servers":[]}\n'
  assert.equal((createStreamParser('claude')(init)[0] as { code: string }).code, 'unsafe')
  const tool = '{"type":"stream_event","event":{"type":"content_block_start","content_block":{"type":"tool_use"}}}\n'
  assert.equal((createStreamParser('claude')(tool)[0] as { code: string }).code, 'unsafe')
  assert.deepEqual(createStreamParser('codex')('not json\n'), [])
})

test('argument builders turn tools and user configuration off', () => {
  const claude = claudeArgs('claude-sonnet-5-6', 'low')
  const after_ = (flag: string) => claude[claude.indexOf(flag) + 1]
  assert.equal(after_('--tools'), '')
  assert.equal(after_('--setting-sources'), '')
  for (const flag of ['--safe-mode', '--strict-mcp-config', '--disable-slash-commands', '--no-session-persistence']) assert.ok(claude.includes(flag), flag)
  assert.ok(!claude.includes('--bare'), '--bare would disable subscription login')
  assert.equal(after_('--model'), 'claude-sonnet-5-6')
  assert.ok(!claudeArgs('', '').includes('--model'))

  const codex = codexArgs('m', 'low')
  assert.equal(codex.at(-1), '-', 'prompt comes from stdin')
  assert.equal(codex[codex.indexOf('--sandbox') + 1], 'read-only')
  for (const f of ['shell_tool', 'unified_exec', 'view_image', 'plugins', 'apps', 'hooks', 'multi_agent']) {
    assert.equal(CODEX_FEATURE_FLAGS[CODEX_FEATURE_FLAGS.indexOf(f) - 1], '--disable', f)
  }
  assert.match(codexConfig('/x/models.json'), /model_catalog_json = "\/x\/models\.json"[\s\S]*project_doc_max_bytes = 0/)
  const [model] = stripCodexCatalog({ models: [{ slug: 'm', tool_mode: 'code_mode_only', apply_patch_tool_type: 'freeform' }] }).models as Array<Record<string, unknown>>
  assert.equal(model.slug, 'm')
  assert.equal(model.tool_mode, null)
  assert.equal(model.apply_patch_tool_type, null)
  assert.throws(() => stripCodexCatalog({}))
})

/** A stand-in `claude` on PATH. */
async function fakeCli(name: string, body: string): Promise<NodeJS.ProcessEnv> {
  const dir = await fs.mkdtemp(path.join(tmp, `${name}-`))
  await fs.writeFile(path.join(dir, 'claude'), `#!${process.execPath}\n${body}`, { mode: 0o755 })
  return { PATH: dir }
}
const finished = async (run: ChatRun) => {
  while (!run.done) await run.changed()
  return run
}
const input = { agent: 'claude' as const, model: '', effort: '' }

test('a run sends the prompt on stdin and collects the reply', { skip: process.platform === 'win32' }, async () => {
  const env = await fakeCli('ok', `let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{
    console.log(JSON.stringify({type:'stream_event',event:{type:'content_block_delta',delta:{type:'text_delta',text:s+'|'+require('fs').readdirSync('.').length}}}));
    console.log(JSON.stringify({type:'result',is_error:false,usage:{}}))})`)
  assert.equal((await findCli('claude', env, tmp))?.bin, path.join(env.PATH!, 'claude'))
  const run = await finished(startChatRun({ ...input, prompt: 'hi', env }))
  assert.equal(run.error, null)
  assert.equal(run.text, 'hi|0', 'prompt on stdin, empty working directory')
})

test('stop, timeout, output cap and a failed exit end a run', { skip: process.platform === 'win32' }, async () => {
  const hang = await fakeCli('hang', 'process.stdin.resume();setInterval(()=>{},1000)')
  const stopped = startChatRun({ ...input, prompt: 'x', env: hang })
  stopped.stop()
  assert.equal(stopped.error?.code, 'stopped')
  assert.equal((await finished(startChatRun({ ...input, prompt: 'x', env: hang, timeoutMs: 300 }))).error?.code, 'timeout')
  const loud = await fakeCli('loud', `const l=JSON.stringify({type:'stream_event',event:{type:'content_block_delta',delta:{type:'text_delta',text:'x'.repeat(50000)}}});for(let i=0;i<20;i++)console.log(l);setInterval(()=>{},1000)`)
  const capped = await finished(startChatRun({ ...input, prompt: 'x', env: loud }))
  assert.equal(capped.error?.code, 'too_large')
  assert.equal(capped.text.length, 200_000)
  const broken = await fakeCli('broken', `process.stderr.write('Error: Not logged in.');process.exit(1)`)
  assert.equal((await finished(startChatRun({ ...input, prompt: 'x', env: broken }))).error?.code, 'signed_out')
})

test('chat.start only accepts the two agents and listed models and efforts', async () => {
  const handlers = new Map<string, (i: any) => Promise<any>>()
  const started: unknown[] = []
  let stopped = 0
  const host = mockHost()
  const chat = registerChatHandlers(
    { ...host, panels: { handle: (n: string, h: any) => (handlers.set(n, h), { dispose() {} }), post() {} }, host: { has: () => false, call: async () => null } } as never,
    {
      resolveSessionWorkspace: async () => null,
      takeText: (i) => i.text,
      invalid: (m) => new Error(m),
      execOrcaCli: async (args) =>
        args[1] === 'installed'
          ? { agents: [{ id: 'claude' }, { id: 'codex' }] }
          : args[1] === 'models'
            ? [{ agent: 'claude', models: [{ id: 'sonnet', efforts: ['low'] }, { id: '--bad', efforts: [] }] }]
            : { agents: [] },
      find: async () => ({ bin: 'x', path: '' }),
      startRun: (i) => {
        started.push(i)
        return { text: 'hello', done: true, error: null, tokens: null, changed: async () => {}, stop: () => void stopped++ }
      }
    }
  )
  const start = handlers.get('chat.start')!
  const ok = { agent: 'claude', model: 'sonnet', effort: 'low', text: 'hi', sessionId: 's' }
  for (const bad of [{ agent: 'sh' }, { model: '--bad' }, { model: 'opus' }, { effort: '-x' }, { effort: 'max' }, { text: '  ' }]) {
    await assert.rejects(start({ ...ok, ...bad }), `${JSON.stringify(bad)}`)
  }
  assert.equal(started.length, 0)
  const { runId } = await start(ok)
  assert.deepEqual(await handlers.get('chat.poll')!({ runId, from: 2 }), { text: 'llo', next: 5, done: true })
  await start(ok)
  chat.stopSession('s')
  assert.equal(stopped, 1)
  chat.dispose()
})
