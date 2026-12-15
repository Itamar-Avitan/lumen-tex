import type { ForwardHit } from '../protocol'

export interface SyncForwardTarget {
  file?: string
  line: number
}

const MAX_CACHE_ENTRIES = 500
const cache = new Map<string, ForwardHit | null>()

function cacheKey(sessionId: string, rev: number, target: SyncForwardTarget): string {
  const file = (target.file ?? '').replace(/\\/g, '/').replace(/^\.\//, '')
  return `${sessionId}\0${rev}\0${file}\0${target.line}`
}

function getCached(key: string): ForwardHit | null | undefined {
  if (!cache.has(key)) return undefined
  const val = cache.get(key)!
  // Refresh LRU order
  cache.delete(key)
  cache.set(key, val)
  return val
}

function setCached(key: string, value: ForwardHit | null): void {
  if (cache.has(key)) cache.delete(key)
  cache.set(key, value)
  if (cache.size > MAX_CACHE_ENTRIES) {
    const oldest = cache.keys().next().value
    if (oldest !== undefined) cache.delete(oldest)
  }
}

export function clearSyncForwardCache(sessionId?: string): void {
  if (!sessionId) {
    cache.clear()
    return
  }
  const prefix = `${sessionId}\0`
  for (const key of cache.keys()) {
    if (key.startsWith(prefix)) cache.delete(key)
  }
}

export type SyncForwardBatchRequester = (
  sessionId: string,
  targets: SyncForwardTarget[]
) => Promise<{ hits: Array<ForwardHit | null> }>

async function defaultRequester(
  sessionId: string,
  targets: SyncForwardTarget[]
): Promise<{ hits: Array<ForwardHit | null> }> {
  return orca.plugin.request('latex.syncForwardBatch', { sessionId, targets })
}

export async function syncForwardBatch(
  sessionId: string,
  rev: number,
  targets: SyncForwardTarget[],
  requester: SyncForwardBatchRequester = defaultRequester
): Promise<Array<ForwardHit | null>> {
  if (!sessionId || targets.length === 0) return targets.map(() => null)

  const results: Array<ForwardHit | null | undefined> = new Array(targets.length).fill(undefined)
  const missingByKey = new Map<string, { target: SyncForwardTarget; indices: number[] }>()

  for (let i = 0; i < targets.length; i += 1) {
    const t = targets[i]
    const key = cacheKey(sessionId, rev, t)
    const hit = getCached(key)
    if (hit !== undefined) {
      results[i] = hit
      continue
    }
    const existing = missingByKey.get(key)
    if (existing) {
      existing.indices.push(i)
    } else {
      missingByKey.set(key, { target: t, indices: [i] })
    }
  }

  if (missingByKey.size > 0) {
    const entries = [...missingByKey.entries()]
    try {
      const res = await requester(
        sessionId,
        entries.map(([, entry]) => entry.target)
      )
      const hits = Array.isArray(res?.hits) ? res.hits : []
      for (let j = 0; j < entries.length; j += 1) {
        const [key, entry] = entries[j]
        const hit = hits[j] ?? null
        setCached(key, hit)
        for (const idx of entry.indices) {
          results[idx] = hit
        }
      }
    } catch {
      for (const [, entry] of entries) {
        for (const idx of entry.indices) {
          results[idx] = null
        }
      }
    }
  }

  return results.map((r) => r ?? null)
}
