// Antigravity (`agy`) for the Assistant. It has no no-tools flag, so text-only rests on layers,
// verified against agy 1.6.7:
//   1. a throwaway HOME holding only a link to the login: none of the user's GEMINI.md, skills,
//      plugins, hooks or MCP servers;
//   2. our own agent with `tools: []`, which leaves only `manage_task` declared to the model;
//   3. a PreToolUse hook that denies every tool (it fails open if the hook itself errors);
//   4. a guard that kills the run on anything but text, or if another agent started.
// Layers 2 and 3 are what protect reads, so only the versions in AGY_CHECKED run, and never updated by us.
import { mkdir, symlink, writeFile } from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import type { AgentModelChoice } from '../../src/protocol'

export const AGY_AGENT = 'lumen'
/** Versions whose isolation was checked by hand; a new one may name or gate its tools differently. */
export const AGY_CHECKED = ['1.6.7']
const TOKEN = path.join('.gemini', 'antigravity-cli', 'antigravity-oauth-token')
const DENY = `printf '{"decision":"deny","reason":"text only"}'`

export async function prepareAgyHome(runDir: string, system: string, env: NodeJS.ProcessEnv = process.env): Promise<string> {
  const home = path.join(runDir, 'agy-home')
  const config = path.join(home, '.gemini', 'config')
  const cli = path.join(home, '.gemini', 'antigravity-cli')
  await mkdir(path.join(config, 'agents'), { recursive: true, mode: 0o700 })
  await mkdir(cli, { recursive: true, mode: 0o700 })
  await symlink(path.join(env.HOME || os.homedir(), TOKEN), path.join(home, TOKEN))
  await writeFile(path.join(cli, 'settings.json'), JSON.stringify({ permissions: { allow: [] } }))
  await writeFile(
    path.join(config, 'hooks.json'),
    JSON.stringify({ 'lumen-deny': { PreToolUse: [{ matcher: '*', hooks: [{ type: 'command', command: DENY }] }] } })
  )
  await writeFile(
    path.join(config, 'agents', `${AGY_AGENT}.md`),
    `---\nname: ${AGY_AGENT}\ndescription: Text-only writing assistant.\nmainAgent: true\nsubagent: false\ntools: []\n---\n${system}\n`,
    { mode: 0o600 }
  )
  return home
}

/** The user's environment minus anything that could point agy back at their own configuration. */
export function agyEnv(env: NodeJS.ProcessEnv, home: string): NodeJS.ProcessEnv {
  const kept = Object.entries(env).filter(([key]) => !/^(GEMINI|ANTIGRAVITY|AGY|XDG)_/i.test(key))
  // The throwaway HOME has no record of an update check, so agy would update itself on every run.
  return { ...Object.fromEntries(kept), HOME: home, USERPROFILE: home, AGY_CLI_DISABLE_AUTO_UPDATE: '1' }
}

export function agyArgs(model: string): string[] {
  // `-p ""` with stream-json input: the prompt arrives on stdin.
  return [
    '--no-server',
    '--agent', AGY_AGENT,
    '--disable-slash-commands',
    '--sandbox',
    '--input-format', 'stream-json',
    '--output-format', 'stream-json',
    ...(model ? ['--model', model] : []),
    '-p', ''
  ]
}

export const agyStdin = (prompt: string): string => `${JSON.stringify({ event: 'user', message: { content: prompt } })}\n`

const EFFORTS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']

/** `agy models` lists `id-effort<TAB>Label (Effort)`; one entry per model, its efforts beside it. */
export function parseAgyModels(output: string): AgentModelChoice[] {
  const models = new Map<string, AgentModelChoice>()
  for (const line of output.split('\n')) {
    const match = /^([A-Za-z0-9][\w.:/-]*)\t(.+?)\s*$/.exec(line)
    if (!match) continue
    const [, full, label] = match
    const effort = EFFORTS.find((e) => full.endsWith(`-${e}`)) ?? ''
    const id = effort ? full.slice(0, -effort.length - 1) : full
    const name = effort ? label.replace(/\s*\([^()]*\)$/, '') : label
    const model = models.get(id) ?? { id, label: name, efforts: [], isDefault: models.size === 0 }
    if (effort) model.efforts.push({ value: effort, label: effort })
    models.set(id, model)
  }
  for (const model of models.values()) model.efforts.sort((a, b) => EFFORTS.indexOf(a.value) - EFFORTS.indexOf(b.value))
  return [...models.values()]
}

/** The id to pass to `--model`: these models carry their effort in the name. */
export function agyModelId(model: AgentModelChoice | undefined, effort: string): string {
  if (!model) return ''
  if (!model.efforts.length) return model.id
  const has = (value: string) => model.efforts.some((e) => e.value === value)
  return `${model.id}-${has(effort) ? effort : has('medium') ? 'medium' : model.efforts[0].value}`
}
