import assert from 'node:assert/strict'
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { after, test } from 'node:test'
import { mockHost, mountWorker } from 'orca/testing'
import { LocalTransport, type CompileTransport } from '../transport/index'
import { buildAgentAskPrompt } from './ask'
import {
  clampStatusBarPayload,
  handleAgentToolAfter,
  registerAgentHandlers
} from './register'
import { collectAgentSuggestions, parseAgentSuggestionsJson } from './suggestions'

const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'lumen-agent-test-'))
after(() => fs.rm(tmp, { recursive: true, force: true }))

test('handleAgentToolAfter emits agent.edited only for edit tools inside active projectDir', () => {
  const posted: Array<{ event: string; payload: unknown }> = []
  const projects = [{ projectDir: '/papers/neurips', isRemote: false, hostKey: 'local', workspaceId: 'ws1' }]

  // 1. Edit tool inside project
  const hits1 = handleAgentToolAfter(
    {
      agent: 'claude',
      workspaceId: 'ws1',
      terminalId: 'term-1',
      tool: 'Edit',
      input: { file_path: '/papers/neurips/sections/intro.tex', old_string: 'a', new_string: 'b' }
    },
    () => projects,
    (event, payload) => posted.push({ event, payload }),
    12345
  )
  assert.equal(hits1.length, 1)
  assert.equal(hits1[0].rel, 'sections/intro.tex')
  assert.equal(hits1[0].agent, 'claude')
  assert.equal(hits1[0].terminalId, 'term-1')
  assert.equal(hits1[0].hostKey, 'local')
  assert.equal(hits1[0].workspaceId, 'ws1')
  assert.equal(posted.length, 1)

  // 2. Read tool should be ignored
  const hits2 = handleAgentToolAfter(
    {
      agent: 'claude',
      workspaceId: 'ws1',
      tool: 'read_file',
      input: { file_path: '/papers/neurips/main.tex' }
    },
    () => projects,
    (event, payload) => posted.push({ event, payload })
  )
  assert.equal(hits2.length, 0)

  // 3. Path outside project should be ignored
  const hits3 = handleAgentToolAfter(
    {
      agent: 'codex',
      workspaceId: 'ws1',
      tool: 'write_file',
      input: { path: '/other/repo/main.tex' }
    },
    () => projects,
    (event, payload) => posted.push({ event, payload })
  )
  assert.equal(hits3.length, 0)

  // 4. Writing .lumen/agent-suggestions/*.json should be ignored
  const hits4 = handleAgentToolAfter(
    {
      agent: 'claude',
      workspaceId: 'ws1',
      tool: 'Write',
      input: { file_path: '/papers/neurips/.lumen/agent-suggestions/req1.json' }
    },
    () => projects,
    (event, payload) => posted.push({ event, payload })
  )
  assert.equal(hits4.length, 0)
})

test('clampStatusBarPayload enforces 64-char text and 256-char tooltip limits', () => {
  const longText = 'x'.repeat(100)
  const longTooltip = 'y'.repeat(400)
  const clamped = clampStatusBarPayload({
    text: longText,
    tooltip: longTooltip,
    tone: 'success',
    visible: true
  })
  assert.equal(clamped.id, 'lumen-build-status')
  assert.equal(clamped.text?.length, 64)
  assert.ok(clamped.text?.endsWith('…'))
  assert.equal(clamped.tooltip?.length, 256)
  assert.ok(clamped.tooltip?.endsWith('…'))
})

test('registerAgentHandlers wires agent.tool.after hook, agent.ask, agent.focusTerminal, and statusBar.sync', async () => {
  const host = mockHost({
    capabilities: ['workspace:read', 'workspace:write', 'agent:read', 'agent:launch', 'terminal:send'],
    results: {
      'workspace.readContext': { workspaceId: 'ws-1', branch: 'main', displayName: 'paper', terminals: [] },
      'agent.launch': { terminalId: 'term-launched' },
      'terminal.sendText': { accepted: true },
      'terminal.focus': { focused: true },
      'statusBar.update': { ok: true }
    }
  })

  const recordedMeta: Array<{ id: string; kind: string }> = []
  const worker = await mountWorker(
    {
      default(orca) {
        registerAgentHandlers(orca, {
          getActiveProjectDirs: () => ['/proj'],
          resolveSessionWorkspace: async () => ({ workspaceId: 'ws-1', projectDir: '/proj' }),
          recordRequestMeta: (id, meta) => recordedMeta.push({ id, kind: meta.kind })
        })
      }
    },
    { host }
  )

  try {
    // 1. Hook fire
    await worker.hooks.fire('agent.tool.after', {
      agent: 'claude',
      workspaceId: 'ws-1',
      terminalId: 'term-9',
      tool: 'Edit',
      input: { file_path: '/proj/main.tex' }
    })
    assert.equal(worker.posts.length, 1)
    assert.equal(worker.posts[0].event, 'agent.edited')

    // 2. agent.ask -> launch
    const launchRes = (await worker.request('agent.ask', {
      sessionId: 's1',
      file: 'main.tex',
      startLine: 10,
      endLine: 15,
      selectedText: 'This is wordy text.',
      prompt: 'Tighten to save 3 lines',
      agentKind: 'claude',
      venue: 'NeurIPS'
    })) as { ok: boolean; mode: string; terminalId: string; requestId: string }
    assert.equal(launchRes.ok, true)
    assert.equal(launchRes.mode, 'launched')
    assert.equal(launchRes.terminalId, 'term-launched')
    assert.ok(launchRes.requestId)
    assert.equal(recordedMeta.length, 1)

    const launchCalls = host.callsOf('agent.launch') as Array<{ prompt: string; agent: string }>
    assert.equal(launchCalls.length, 1)
    assert.match(launchCalls[0].prompt, /Do NOT edit any \.tex/)
    assert.match(launchCalls[0].prompt, /\.lumen\/agent-suggestions\//)

    // 3. agent.ask -> send to running terminal
    const sendRes = (await worker.request('agent.ask', {
      sessionId: 's1',
      file: 'main.tex',
      startLine: 10,
      endLine: 15,
      selectedText: 'Draft',
      prompt: 'Fix grammar',
      targetTerminalId: 'term-existing'
    })) as { ok: boolean; mode: string; terminalId: string }
    assert.equal(sendRes.ok, true)
    assert.equal(sendRes.mode, 'sent')
    assert.equal(sendRes.terminalId, 'term-existing')

    // 4. agent.focusTerminal
    const focusRes = (await worker.request('agent.focusTerminal', { terminalId: 'term-existing' })) as { focused: boolean }
    assert.equal(focusRes.focused, true)

    // 5. statusBar.sync
    const sbRes = (await worker.request('statusBar.sync', {
      text: '✓ main.pdf · 8.6/9 pp',
      tone: 'success',
      tooltip: 'Ready',
      visible: true
    })) as { ok: boolean }
    assert.equal(sbRes.ok, true)
    assert.equal(host.callsOf('statusBar.update').length, 1)
  } finally {
    await worker.deactivate()
  }
})

test('parseAgentSuggestionsJson and collectAgentSuggestions parse valid JSON, consume local files, and handle malformed JSON gracefully', async () => {
  const ws = path.join(tmp, 'agent-ws')
  const sugDir = path.join(ws, '.lumen', 'agent-suggestions')
  await fs.mkdir(sugDir, { recursive: true })

  const mainTex = 'Line 1\nThis is very wordy and repetitive prose.\nLine 3\n'
  await fs.writeFile(path.join(ws, 'main.tex'), mainTex)

  await fs.writeFile(
    path.join(sugDir, 'req1.json'),
    JSON.stringify([
      {
        file: 'main.tex',
        line: 2,
        original: 'very wordy and repetitive prose.',
        proposed: 'concise prose.',
        rationale: 'Tightened by 3 words.'
      },
      {
        file: '../outside.tex',
        line: 1,
        original: 'a',
        proposed: 'b'
      }
    ])
  )
  await fs.writeFile(path.join(sugDir, 'broken.json'), '{not valid json')

  const collected = await collectAgentSuggestions({
    projectDir: ws,
    transport: new LocalTransport(),
    readProjectFile: async (rel) => fs.readFile(path.join(ws, rel), 'utf8').catch(() => null),
    defaultAgent: { kind: 'claude', label: 'Claude' }
  })

  assert.equal(collected.suggestions.length, 1)
  assert.equal(collected.suggestions[0].source, 'agent')
  assert.deepEqual(collected.suggestions[0].agent, { kind: 'claude', label: 'Claude' })
  assert.equal(collected.suggestions[0].anchor.file, 'main.tex')
  assert.equal(collected.suggestions[0].anchor.line, 2)
  assert.equal(collected.suggestions[0].anchor.startCol, 8)
  assert.equal(collected.suggestions[0].proposedText, 'concise prose.')
  assert.equal(collected.errors.length, 1)
  assert.equal(collected.errors[0].file, 'broken.json')
  assert.deepEqual(collected.consumedFiles, ['broken.json', 'req1.json'])

  // Second run should find zero unconsumed files
  const second = await collectAgentSuggestions({
    projectDir: ws,
    transport: new LocalTransport()
  })
  assert.equal(second.suggestions.length, 0)
  assert.equal(second.consumedFiles.length, 0)

  // SSH transport uses agent_suggestions_read / agent_suggestions_consume
  const calls: Array<{ op: string; payload: Record<string, unknown> }> = []
  const fakeSsh = {
    kind: 'ssh',
    async execHelper(op: string, payload: Record<string, unknown>) {
      calls.push({ op, payload })
      if (op === 'agent_suggestions_read') {
        return {
          files: [
            {
              name: 'remote1.json',
              text: JSON.stringify([{ file: 'main.tex', line: 1, original: 'Line 1', proposed: 'Line One' }])
            }
          ]
        }
      }
      return { ok: true }
    }
  } as unknown as CompileTransport

  const sshCollected = await collectAgentSuggestions({ projectDir: '/remote/paper', transport: fakeSsh })
  assert.deepEqual(
    calls.map((c) => c.op),
    ['agent_suggestions_read', 'agent_suggestions_consume']
  )
  assert.deepEqual(calls[1].payload.names, ['remote1.json'])
  assert.equal(sshCollected.suggestions.length, 1)

  const malformed = await parseAgentSuggestionsJson('not json')
  assert.equal(malformed.ok, false)

  const prompt = buildAgentAskPrompt({
    requestId: 'req-abc',
    file: 'main.tex',
    startLine: 5,
    endLine: 8,
    selectedText: 'foo',
    prompt: 'bar'
  })
  assert.match(prompt, /\.lumen\/agent-suggestions\/req-abc\.json/)
})

test('Milestone 1 Agent: signals 0-parsed malformed and empty suggestion files cleanly', async () => {
  const ws = path.join(tmp, 'agent-zero-parsed')
  const sugDir = path.join(ws, '.lumen', 'agent-suggestions')
  await fs.mkdir(sugDir, { recursive: true })
  await fs.writeFile(path.join(ws, 'main.tex'), 'Hello world\n')

  // Valid JSON array whose items all fail validation (e.g. bad fields / traversal) -> 0 parsed -> ok: false + error + zeroParsedFiles
  await fs.writeFile(
    path.join(sugDir, 'invalid_items.json'),
    JSON.stringify([{ bad: 1 }, { file: '../secret.tex', line: 1, original: 'a', proposed: 'b' }])
  )
  // Valid empty array -> 0 parsed -> zeroParsedFiles
  await fs.writeFile(path.join(sugDir, 'empty.json'), '[]')
  // Oversized (> 1 MiB) suggestion file -> 0 parsed -> zeroParsedFiles + error + consumed
  await fs.writeFile(path.join(sugDir, 'oversized.json'), Buffer.alloc(1024 * 1024 + 32, 32))

  const parsedInvalid = await parseAgentSuggestionsJson(
    JSON.stringify([{ file: 'main.tex', line: -5, original: 'a', proposed: 'b' }])
  )
  assert.equal(parsedInvalid.ok, false)
  assert.equal(parsedInvalid.suggestions.length, 0)
  assert.ok(parsedInvalid.error)

  const collected = await collectAgentSuggestions({
    projectDir: ws,
    transport: new LocalTransport()
  })
  assert.equal(collected.suggestions.length, 0)
  assert.deepEqual(collected.consumedFiles, ['empty.json', 'invalid_items.json', 'oversized.json'])
  assert.deepEqual(collected.zeroParsedFiles, ['empty.json', 'invalid_items.json', 'oversized.json'])
  assert.equal(collected.errors.length, 2)
  assert.equal(collected.errors[0].file, 'invalid_items.json')
  assert.equal(collected.errors[1].file, 'oversized.json')
})
