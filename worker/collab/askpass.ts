// Ephemeral secret-free GIT_ASKPASS handoff (F4, S4, S6).
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { withRegisteredSecret } from './redact'

export interface AskpassContext {
  askpassPath: string
  env: NodeJS.ProcessEnv
  gitPrefixArgs: string[]
}

const ASKPASS_POSIX_SCRIPT = [
  '#!/bin/sh',
  'case "$1" in',
  '  *[Uu]sername*) printf "%s\\n" "git" ;;',
  '  *) printf "%s\\n" "$LUMEN_OL_GIT_TOKEN" ;;',
  'esac',
  ''
].join('\n')

const ASKPASS_WIN32_SCRIPT = [
  '@echo off',
  'setlocal enabledelayedexpansion',
  'set "PROMPT=%~1"',
  'echo(!PROMPT! | findstr /i "username" >nul',
  'if !errorlevel!==0 (',
  '  echo(git',
  ') else (',
  '  echo(!LUMEN_OL_GIT_TOKEN!',
  ')',
  ''
].join('\r\n')

export async function withAskpass<T>(token: string, fn: (ctx: AskpassContext) => Promise<T>): Promise<T> {
  if (!token || typeof token !== 'string') {
    throw new Error('Askpass token is required')
  }
  return withRegisteredSecret(token, async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lumen-askpass-'))
    await fs.chmod(dir, 0o700).catch(() => {})
    const isWin = process.platform === 'win32'
    const askpassPath = path.join(dir, isWin ? 'askpass.cmd' : 'askpass')
    try {
      await fs.writeFile(askpassPath, isWin ? ASKPASS_WIN32_SCRIPT : ASKPASS_POSIX_SCRIPT, { mode: 0o700 })
      if (!isWin) {
        await fs.chmod(askpassPath, 0o700).catch(() => {})
      }
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        GIT_ASKPASS: askpassPath,
        LUMEN_OL_GIT_TOKEN: token,
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_TERMINAL_PROMPT: '0',
        GCM_INTERACTIVE: 'never',
        SSH_ASKPASS_REQUIRE: 'never'
      }
      const gitPrefixArgs = ['-c', 'credential.helper=', '-c', 'core.askPass=']
      return await fn({ askpassPath, env, gitPrefixArgs })
    } finally {
      await fs.rm(dir, { recursive: true, force: true }).catch(() => {})
    }
  })
}
