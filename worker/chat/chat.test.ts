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
  combineInstructions,
  createStreamParser,
  findCli,
  MAX_INSTRUCTIONS_CHARS,
  readInstructions,
  startChatRun,
  stripCodexCatalog,
  systemPrompt,
  SYSTEM_PROMPT,
  type ChatAgentId,
  type ChatEvent,
  type ChatRun
} from './cli'
import { agyArgs, agyEnv, agyModelId, agyStdin, parseAgyModels, prepareAgyHome } from './agy'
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
  const claude = claudeArgs('claude-sonnet-5-6', 'low', '/tmp/system.txt')
  const after_ = (flag: string) => claude[claude.indexOf(flag) + 1]
  assert.equal(after_('--tools'), '')
  assert.equal(after_('--setting-sources'), '')
  for (const flag of ['--safe-mode', '--strict-mcp-config', '--disable-slash-commands', '--no-session-persistence']) assert.ok(claude.includes(flag), flag)
  assert.ok(!claude.includes('--bare'), '--bare would disable subscription login')
  assert.equal(after_('--model'), 'claude-sonnet-5-6')
  assert.equal(after_('--system-prompt-file'), '/tmp/system.txt')
  assert.ok(!claudeArgs('', '', 'f').includes('--model'))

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
  assert.equal((await finished(startChatRun({ ...input, prompt: 'x', env: hang, idleMs: 300 }))).error?.code, 'timeout')
  const loud = await fakeCli('loud', `const l=JSON.stringify({type:'stream_event',event:{type:'content_block_delta',delta:{type:'text_delta',text:'x'.repeat(50000)}}});for(let i=0;i<20;i++)console.log(l);setInterval(()=>{},1000)`)
  const capped = await finished(startChatRun({ ...input, prompt: 'x', env: loud }))
  assert.equal(capped.error?.code, 'too_large')
  assert.equal(capped.text.length, 200_000)
  const broken = await fakeCli('broken', `process.stderr.write('Error: Not logged in.');process.exit(1)`)
  assert.equal((await finished(startChatRun({ ...input, prompt: 'x', env: broken }))).error?.code, 'signed_out')
})

const alivePid = (pid: number) => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
/** A fake CLI that writes its pid, ignores SIGTERM, then runs `then`. */
const stubborn = async (name: string, then: string) => {
  const pidFile = path.join(tmp, `${name}.pid`)
  // `codex debug models` is asked before a run; it must answer and exit.
  const env = await fakeCli(name, `if(process.argv[2]==='debug'){console.log('{"models":[{"slug":"m"}]}');process.exit(0)}require('fs').writeFileSync(${JSON.stringify(pidFile)},String(process.pid));process.on('SIGTERM',()=>{});process.stdin.resume();${then};setInterval(()=>{},1000)`)
  const pid = async () => {
    for (;;) {
      const n = Number(await fs.readFile(pidFile, 'utf8').catch(() => ''))
      if (n) return n
      await sleep(20)
    }
  }
  return { env, pid }
}

test('a codex stopped before it answers may finish saving its login; shutdown does not wait', { skip: process.platform === 'win32' }, async () => {
  const codex = { agent: 'codex' as const, model: '', effort: '', prompt: 'x', stopGraceMs: 600 }
  const fake = await stubborn('codex-grace', '')
  // An empty home of its own, so the real login is never linked.
  const fakeEnv: NodeJS.ProcessEnv = { ...fake.env, HOME: tmp, CODEX_HOME: tmp }
  await fs.rename(path.join(fakeEnv.PATH!, 'claude'), path.join(fakeEnv.PATH!, 'codex'))
  const run = startChatRun({ ...codex, env: fakeEnv })
  const pid = await fake.pid()
  run.stop()
  assert.equal(run.error?.code, 'stopped', 'the panel hears at once')
  await sleep(250)
  assert.ok(alivePid(pid), 'still running inside the grace time')
  await sleep(2800)
  assert.ok(!alivePid(pid), 'killed after it')
})

test('disposing the plugin kills a stopped codex that is still in its grace time', { skip: process.platform === 'win32', timeout: 15_000 }, async () => {
  const fake = await stubborn('codex-dispose', '')
  await fs.rename(path.join(fake.env.PATH!, 'claude'), path.join(fake.env.PATH!, 'codex'))
  const env: NodeJS.ProcessEnv = { ...fake.env, HOME: tmp, CODEX_HOME: tmp }
  const handlers = new Map<string, (i: any) => Promise<any>>()
  const chat = registerChatHandlers(
    { ...mockHost(), panels: { handle: (n: string, h: any) => (handlers.set(n, h), { dispose() {} }), post() {} }, host: { has: () => false, call: async () => null } } as never,
    {
      resolveSessionWorkspace: async () => null,
      takeText: (i) => i.text,
      invalid: (m) => new Error(m),
      execOrcaCli: async () => ({ agents: [] }),
      find: async () => ({ bin: 'x', path: '' }),
      startRun: (i) => startChatRun({ ...i, env, stopGraceMs: 10_000 })
    }
  )
  const { runId } = await handlers.get('chat.start')!({ agent: 'codex', model: '', effort: '', text: 'x', sessionId: 's' })
  const pid = await fake.pid()
  await handlers.get('chat.stop')!({ runId })
  assert.equal((await handlers.get('chat.poll')!({ runId, from: 0 })).done, true)
  chat.stopSession('s')
  assert.ok(alivePid(pid), 'still in its grace time')
  chat.dispose()
  await sleep(500)
  assert.ok(!alivePid(pid), 'killed with the plugin')
})

test('a run that reports a tool is force-killed at once', { skip: process.platform === 'win32' }, async () => {
  const init = JSON.stringify({ type: 'system', subtype: 'init', tools: ['Bash'], mcp_servers: [] })
  const fake = await stubborn('unsafe', `console.log(${JSON.stringify(init)})`)
  const run = await finished(startChatRun({ ...input, prompt: 'x', env: fake.env }))
  assert.equal(run.error?.code, 'unsafe')
  const pid = await fake.pid()
  await sleep(500)
  assert.ok(!alivePid(pid), 'no two seconds of grace')
})

test('a reply that keeps coming outlives the silence limit', { skip: process.platform === 'win32' }, async () => {
  const line = JSON.stringify({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'x' } } })
  const env = await fakeCli('steady', `let n=0;const t=setInterval(()=>{console.log(${JSON.stringify(line)});if(++n===12){console.log(JSON.stringify({type:'result',is_error:false,usage:{}}));clearInterval(t)}},100)`)
  const run = await finished(startChatRun({ ...input, prompt: 'x', env, idleMs: 600 }))
  assert.deepEqual([run.error, run.text.length], [null, 12])
})

test('the writing instructions file is followed through a link, capped and appended', { skip: process.platform === 'win32' }, async () => {
  const home = await fs.mkdtemp(path.join(tmp, 'home-'))
  assert.equal(await readInstructions({ HOME: home }), '')
  assert.equal(combineInstructions('from file', ' from box '), 'from file\n\nfrom box')
  assert.equal(combineInstructions('', ''), '')
  assert.equal(combineInstructions('f'.repeat(MAX_INSTRUCTIONS_CHARS), 'box').length, MAX_INSTRUCTIONS_CHARS)
  assert.equal(systemPrompt(''), SYSTEM_PROMPT)
  await fs.mkdir(path.join(home, '.config', 'lumen-tex'), { recursive: true })
  const target = path.join(home, 'notes.md')
  await fs.writeFile(target, `Use British spelling.${'x'.repeat(MAX_INSTRUCTIONS_CHARS)}`)
  await fs.symlink(target, path.join(home, '.config', 'lumen-tex', 'assistant-instructions.md'))
  const text = await readInstructions({ HOME: home })
  assert.equal(text.length, MAX_INSTRUCTIONS_CHARS)
  const system = systemPrompt(text)
  assert.ok(system.startsWith(SYSTEM_PROMPT) && system.includes('Use British spelling.') && system.includes('take priority'))
  const [model] = stripCodexCatalog({ models: [{}] }, system).models as Array<Record<string, unknown>>
  assert.equal(model.base_instructions, system)

  // The run hands claude the same text in a file.
  const env = await fakeCli('system', `const a=process.argv;process.stdin.resume().on('end',()=>{
    console.log(JSON.stringify({type:'result',is_error:false,usage:{},result:require('fs').readFileSync(a[a.indexOf('--system-prompt-file')+1],'utf8')}))})`)
  const run = await finished(startChatRun({ ...input, prompt: 'x', env: { ...env, HOME: home }, instructions: 'Typed in the panel.' }))
  assert.equal(run.text, systemPrompt(combineInstructions(text, 'Typed in the panel.')))
})

const agy = (event: string, body: object) => `${JSON.stringify({ event, [event]: body })}\n`
const agyInit = agy('init', { agent: 'lumen', tools: ['run_command'] })

test('antigravity: text only, and anything else ends the run', () => {
  const parse = createStreamParser('antigravity')
  assert.deepEqual(
    parse(
      agyInit +
        agy('step_update', { step_type: 'user_input', step_index: 0 }) +
        agy('step_update', { step_type: 'agent_response', step_index: 1, text_delta: 'O' }) +
        agy('step_update', { step_type: 'agent_response', step_index: 1, text_delta: 'K' }) +
        agy('result', { status: 'SUCCESS', usage: { input_tokens: 5, output_tokens: 2 } })
    ),
    [{ type: 'text', text: 'O' }, { type: 'text', text: 'K' }, { type: 'tokens', input: 5, output: 2 }, { type: 'done' }]
  )
  const first = (raw: string) => createStreamParser('antigravity')(raw)[0]
  const unsafe = (raw: string) => assert.equal((first(raw) as { code?: string })?.code, 'unsafe', raw)
  unsafe(agy('init', { tools: [] }))
  unsafe(agy('init', { agent: 'other' }))
  unsafe(agy('step_update', { step_type: 'agent_response', text_delta: 'no init' }))
  for (const step of [{ step_type: 'tool', tool_name: 'manage_task' }, { step_type: 'subagent' }]) {
    assert.equal((createStreamParser('antigravity')(agyInit + agy('step_update', step))[0] as { code?: string }).code, 'unsafe')
  }
  assert.deepEqual(createStreamParser('antigravity')(agy('result', { status: 'ERROR' })), [])
})

test('antigravity: the throwaway home has no tools, a deny hook and only the login', { skip: process.platform === 'win32' }, async () => {
  const user = await fs.mkdtemp(path.join(tmp, 'agy-user-'))
  const run = await fs.mkdtemp(path.join(tmp, 'agy-run-'))
  const home = await prepareAgyHome(run, 'SYSTEM', { HOME: user })
  const read = (file: string) => fs.readFile(path.join(home, '.gemini', file), 'utf8')
  assert.match(await read('config/agents/lumen.md'), /^---\nname: lumen\n[\s\S]*\ntools: \[\]\n---\nSYSTEM\n$/)
  const [rule] = JSON.parse(await read('config/hooks.json'))['lumen-deny'].PreToolUse
  assert.equal(rule.matcher, '*')
  assert.match(rule.hooks[0].command, /"decision":"deny"/)
  assert.equal(await fs.readlink(path.join(home, '.gemini/antigravity-cli/antigravity-oauth-token')), path.join(user, '.gemini/antigravity-cli/antigravity-oauth-token'))
  assert.deepEqual((await fs.readdir(path.join(home, '.gemini'), { recursive: true })).sort(), [
    'antigravity-cli', 'antigravity-cli/antigravity-oauth-token', 'antigravity-cli/settings.json', 'config', 'config/agents', 'config/agents/lumen.md', 'config/hooks.json'
  ])
  const env = agyEnv({ PATH: 'p', HOME: user, GEMINI_DIR: 'x', XDG_CONFIG_HOME: 'y', ANTIGRAVITY_X: 'z' }, home)
  assert.deepEqual(env, { PATH: 'p', HOME: home, USERPROFILE: home, AGY_CLI_DISABLE_AUTO_UPDATE: '1' })
  const args = agyArgs('gemini-x-low')
  for (const flag of ['--no-server', '--sandbox', '--disable-slash-commands']) assert.ok(args.includes(flag), flag)
  assert.equal(args[args.indexOf('--agent') + 1], 'lumen')
  assert.ok(!args.includes('--dangerously-skip-permissions'))
  assert.deepEqual(JSON.parse(agyStdin('a\n"b"')), { event: 'user', message: { content: 'a\n"b"' } })
})

test('antigravity: model ids carry the effort', () => {
  const models = parseAgyModels('Fetching available models...\ng-high\tG (High)\ng-low\tG (Low)\norch\tOrchestrator (Neon)\n--bad\tX\n')
  assert.deepEqual(models.map((m) => [m.id, m.label, m.efforts.map((e) => e.value), m.isDefault]), [
    ['g', 'G', ['low', 'high'], true],
    ['orch', 'Orchestrator (Neon)', [], false]
  ])
  assert.equal(agyModelId(models[0], 'high'), 'g-high')
  assert.equal(agyModelId(models[0], ''), 'g-low')
  assert.equal(agyModelId(models[1], ''), 'orch')
  assert.equal(agyModelId(undefined, ''), '')
})

test('antigravity: a run sends the prompt on stdin from an empty directory and temp home', { skip: process.platform === 'win32' }, async () => {
  const dir = await fs.mkdtemp(path.join(tmp, 'agy-bin-'))
  await fs.writeFile(
    path.join(dir, 'agy'),
    `#!${process.execPath}\nif(process.argv[2]==='--version'){console.log(require('fs').readFileSync(${JSON.stringify(path.join(dir, 'version'))},'utf8'));process.exit(process.env.AGY_CLI_DISABLE_AUTO_UPDATE==='1'?0:1)}\nlet s='';process.stdin.on('data',d=>s+=d).on('end',()=>{const out=o=>console.log(JSON.stringify(o));out({event:'init',init:{agent:'lumen'}});
      out({event:'step_update',step_update:{step_type:'agent_response',step_index:1,text_delta:[JSON.parse(s).message.content,require('fs').readdirSync('.').length,process.env.HOME.includes('agy-home')].join('|')}});
      out({event:'result',result:{status:'SUCCESS'}})})`,
    { mode: 0o755 }
  )
  const reply = () => finished(startChatRun({ agent: 'antigravity', model: 'g-low', effort: '', prompt: 'hi', env: { PATH: dir, HOME: dir } }))
  await fs.writeFile(path.join(dir, 'version'), '1.6.7')
  const run = await reply()
  assert.equal(run.error, null)
  assert.equal(run.text, 'hi|0|true')

  // An unchecked version gets no prompt at all.
  await fs.writeFile(path.join(dir, 'version'), '1.6.8')
  const refused = await reply()
  assert.match(refused.error?.message ?? '', /agy 1\.6\.8 has not been checked/)
  assert.equal(refused.text, '')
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
      agyModels: async () => parseAgyModels('g-high\tG (High)\ng-low\tG (Low)\n'),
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
  await assert.rejects(start({ ...ok, instructions: { text: 'x'.repeat(MAX_INSTRUCTIONS_CHARS + 1) } }))
  assert.equal(started.length, 0)
  const { runId } = await start(ok)
  assert.deepEqual(await handlers.get('chat.poll')!({ runId, from: 2 }), { text: 'llo', next: 5, done: true })
  await start({ ...ok, instructions: { text: 'Be brief.' } })
  assert.equal((started.at(-1) as { instructions: string }).instructions, 'Be brief.')
  await start({ ...ok, agent: 'antigravity', model: 'g', effort: 'high' })
  assert.deepEqual([(started.at(-1) as { model: string }).model, (started.at(-1) as { effort: string }).effort], ['g-high', ''])
  await assert.rejects(start({ ...ok, agent: 'antigravity', model: 'g-high', effort: '' }))
  chat.stopSession('s')
  assert.equal(stopped, 2)
  chat.dispose()
})
