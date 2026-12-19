#!/usr/bin/env node
// Verifies Orca plugin manifest, static checks (0 errors, 0 warnings), and clean packaged tree inspect.
import { spawnSync } from 'node:child_process'
import { copyFile, lstat, mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(fileURLToPath(import.meta.url), '../..')

function runCmd(cmd, args, cwd = ROOT) {
  const res = spawnSync(cmd, args, {
    cwd,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024
  })
  return {
    status: res.status ?? 1,
    stdout: res.stdout ?? '',
    stderr: res.stderr ?? ''
  }
}

function parseOrcaJson(label, res) {
  if (res.status !== 0 && !res.stdout.trim()) {
    throw new Error(`${label} failed (exit ${res.status}): ${res.stderr.trim()}`)
  }
  let parsed
  try {
    parsed = JSON.parse(res.stdout)
  } catch (err) {
    throw new Error(`${label} returned non-JSON output: ${err}\n${res.stdout}\n${res.stderr}`)
  }
  if (!parsed.ok) {
    throw new Error(`${label} reported ok=false:\n${JSON.stringify(parsed, null, 2)}`)
  }
  return parsed
}

function assertCleanResult(label, parsed) {
  const result = parsed.result ?? {}
  if (result.valid === false) {
    throw new Error(`${label} reported valid=false:\n${JSON.stringify(result, null, 2)}`)
  }
  const errors = Array.isArray(result.errors) ? result.errors : []
  const warnings = Array.isArray(result.warnings) ? result.warnings : []
  if (errors.length > 0 || warnings.length > 0) {
    throw new Error(`${label} has non-empty errors/warnings:\nerrors=${JSON.stringify(errors)}\nwarnings=${JSON.stringify(warnings)}`)
  }
  for (const listName of ['panels', 'editors']) {
    const entries = Array.isArray(result[listName]) ? result[listName] : []
    for (const entry of entries) {
      const eIssues = Array.isArray(entry.issues) ? entry.issues : []
      const eErrors = Array.isArray(entry.errors) ? entry.errors : []
      const eWarnings = Array.isArray(entry.warnings) ? entry.warnings : []
      if (eIssues.length > 0 || eErrors.length > 0 || eWarnings.length > 0) {
        throw new Error(`${label} ${listName} entry has issues/warnings:\n${JSON.stringify(entry, null, 2)}`)
      }
    }
  }
}

// 1. Validate & Check in repo root
const validateRes = parseOrcaJson('orca plugin validate', runCmd('orca', ['plugin', 'validate', '.', '--json']))
assertCleanResult('orca plugin validate', validateRes)
console.log('orca plugin validate: OK (0 errors, 0 warnings)')

const checkRes = parseOrcaJson('orca plugin check', runCmd('orca', ['plugin', 'check', '.', '--json']))
assertCleanResult('orca plugin check', checkRes)
console.log('orca plugin check: OK (0 errors, 0 warnings)')

// 2. Stage clean working files into temp dir and run `orca plugin inspect`
const gitList = runCmd('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'])
if (gitList.status !== 0) {
  throw new Error(`git ls-files failed: ${gitList.stderr}`)
}

const EXCLUDED_PREFIXES = ['node_modules/', '.git/', '.orca/']
const relFiles = gitList.stdout
  .split('\0')
  .filter(Boolean)
  .filter((rel) => {
    const norm = rel.replace(/\\/g, '/')
    if (EXCLUDED_PREFIXES.some((p) => norm === p.slice(0, -1) || norm.startsWith(p))) return false
    if (norm.split('/').includes('__pycache__')) return false
    return true
  })

const stageDir = await mkdtemp(join(tmpdir(), 'lumen-tex-verify-'))
try {
  let stagedCount = 0
  for (const rel of relFiles) {
    const src = join(ROOT, rel)
    const st = await lstat(src).catch(() => null)
    if (!st || st.isSymbolicLink() || !st.isFile()) continue
    const dst = join(stageDir, rel)
    await mkdir(dirname(dst), { recursive: true })
    await copyFile(src, dst)
    stagedCount += 1
  }

  const inspectRes = parseOrcaJson(
    'orca plugin inspect (clean tree)',
    runCmd('orca', ['plugin', 'inspect', stageDir, '--json'], stageDir)
  )
  assertCleanResult('orca plugin inspect (clean tree)', inspectRes)
  console.log(`orca plugin inspect (${stagedCount} staged files): OK`)
} finally {
  await rm(stageDir, { recursive: true, force: true })
}
