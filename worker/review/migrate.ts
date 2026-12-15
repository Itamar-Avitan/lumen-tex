// Atomic v1 (.lumen-review.json) -> v2 (.lumen-review/) migration (local + SSH review_migrate).
import { createHash } from 'node:crypto'
import * as fs from 'node:fs/promises'
import * as path from 'node:path'
import type { ReviewState } from '../../src/protocol'
import { createCollabBackend, type CollabBackend, type ReviewMigrateResult } from '../collab/backend'
import { isInside } from '../tex/paths'
import type { CompileTransport, WorkspaceEntry } from '../transport/index'
import {
  REVIEW_V2_DIR,
  sanitizeSuggestionV2,
  sanitizeThreadV2,
  serializeRecordV2,
  suggestionToV2Record,
  threadToV2Record,
  type ManifestV2
} from './store-v2'

const LEGACY_FILENAME = '.lumen-review.json'
const MAX_LEGACY_BYTES = 4 * 1024 * 1024

export async function migrateV1ToV2({
  projectDir,
  transport,
  workspace,
  dryRun = false,
  author = 'Author',
  backend: providedBackend
}: {
  projectDir: string
  transport: CompileTransport
  workspace?: WorkspaceEntry | null
  dryRun?: boolean
  author?: string
  backend?: CollabBackend
}): Promise<ReviewMigrateResult> {
  if (!projectDir) {
    return { dryRun, from: 'none', threads: 0, replies: 0, suggestions: 0, backup: null }
  }
  const backend = providedBackend ?? createCollabBackend(projectDir, transport, workspace)
  if (backend.kind === 'ssh') {
    return backend.migrateReview(dryRun)
  }

  const realRoot = await fs.realpath(projectDir)
  const legacyPath = path.join(realRoot, LEGACY_FILENAME)
  const v2Dir = path.join(realRoot, REVIEW_V2_DIR)

  const legacyStat = await fs.lstat(legacyPath).catch(() => null)
  if (!legacyStat) {
    return { dryRun, from: 'none', threads: 0, replies: 0, suggestions: 0, backup: null }
  }
  const realLegacy = await fs.realpath(legacyPath).catch(() => null)
  if (!realLegacy || !isInside(realRoot, realLegacy)) {
    return { dryRun, from: 'none', threads: 0, replies: 0, suggestions: 0, backup: null }
  }

  const legacyBuf = await fs.readFile(realLegacy).catch(() => null)
  if (!legacyBuf) {
    return { dryRun, from: 'none', threads: 0, replies: 0, suggestions: 0, backup: null }
  }
  if (legacyBuf.length > MAX_LEGACY_BYTES) {
    throw Object.assign(new Error('too_large: .lumen-review.json exceeds 4 MiB'), { code: 'too_large' })
  }

  const legacySha = createHash('sha256').update(legacyBuf).digest('hex')
  let parsed: Partial<ReviewState> = {}
  try {
    parsed = JSON.parse(legacyBuf.toString('utf8')) as Partial<ReviewState>
  } catch {
    parsed = {}
  }

  const threads = Array.isArray(parsed.threads)
    ? parsed.threads.map(sanitizeThreadV2).filter((t): t is NonNullable<typeof t> => t !== null)
    : []
  const suggestions = Array.isArray(parsed.suggestions)
    ? parsed.suggestions.map(sanitizeSuggestionV2).filter((s): s is NonNullable<typeof s> => s !== null)
    : []

  const files = new Map<string, string>()
  let replyCount = 0

  for (const t of threads) {
    const { record, replies } = threadToV2Record(t, author)
    record.status = { ...record.status, by: 'migrated' }
    files.set(`threads/${record.id}.json`, serializeRecordV2(record))
    for (const r of replies) {
      files.set(`replies/${record.id}/${r.id}.json`, serializeRecordV2(r))
      replyCount += 1
    }
  }

  for (const s of suggestions) {
    const record = suggestionToV2Record(s, author)
    record.status = { ...record.status, by: 'migrated' }
    files.set(`suggestions/${record.id}.json`, serializeRecordV2(record))
  }

  if (dryRun) {
    return {
      dryRun: true,
      from: 'legacy',
      threads: threads.length,
      replies: replyCount,
      suggestions: suggestions.length,
      backup: null
    }
  }

  const now = Date.now()
  const manifest: ManifestV2 = {
    schema: 2,
    createdBy: 'lumen-tex/0.2.0',
    migratedFrom: { sha256: legacySha, items: threads.length + suggestions.length, at: now }
  }
  files.set('manifest.json', serializeRecordV2(manifest))

  const tmpDir = await fs.mkdtemp(path.join(realRoot, '.lumen-review.tmp-'))
  try {
    for (const [subRel, content] of files) {
      const dst = path.join(tmpDir, subRel)
      await fs.mkdir(path.dirname(dst), { recursive: true })
      const fh = await fs.open(dst, 'w', 0o644)
      try {
        await fh.writeFile(content, 'utf8')
        await fh.sync()
      } finally {
        await fh.close()
      }
    }

    const v2Exists = await fs.stat(v2Dir).then(() => true, () => false)
    if (v2Exists) {
      await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {})
      return {
        dryRun: false,
        from: 'legacy',
        threads: threads.length,
        replies: replyCount,
        suggestions: suggestions.length,
        backup: null
      }
    }

    await fs.rename(tmpDir, v2Dir)
  } catch (err) {
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {})
    throw err
  }

  const backupName = `${LEGACY_FILENAME}.migrated-${now}`
  await fs.rename(legacyPath, path.join(realRoot, backupName))

  return {
    dryRun: false,
    from: 'legacy',
    threads: threads.length,
    replies: replyCount,
    suggestions: suggestions.length,
    backup: backupName
  }
}
