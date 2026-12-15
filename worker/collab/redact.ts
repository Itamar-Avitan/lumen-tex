// Central secret redaction for all worker logs, RPC errors, and child process outputs (S5).

const knownSecretCounts = new Map<string, number>()

export function registerSecret(secret: string | null | undefined): void {
  if (typeof secret !== 'string') return
  const trimmed = secret.trim()
  if (trimmed.length >= 4) {
    knownSecretCounts.set(trimmed, (knownSecretCounts.get(trimmed) ?? 0) + 1)
  }
}

export function unregisterSecret(secret: string | null | undefined): void {
  if (typeof secret !== 'string') return
  const trimmed = secret.trim()
  const count = knownSecretCounts.get(trimmed)
  if (!count) return
  if (count <= 1) knownSecretCounts.delete(trimmed)
  else knownSecretCounts.set(trimmed, count - 1)
}

export function withRegisteredSecret<T>(secret: string | null | undefined, fn: () => Promise<T>): Promise<T> {
  const trimmed = typeof secret === 'string' ? secret.trim() : ''
  const active = trimmed.length >= 4
  if (active) registerSecret(trimmed)
  return fn().finally(() => {
    if (active) unregisterSecret(trimmed)
  })
}

export function redact(input: string, extraSecrets?: Array<string | null | undefined>): string {
  if (!input) return ''
  let out = String(input)

  const candidates = new Set<string>(knownSecretCounts.keys())
  if (extraSecrets) {
    for (const s of extraSecrets) {
      if (typeof s === 'string' && s.trim().length >= 4) candidates.add(s.trim())
    }
  }
  for (const secret of candidates) {
    if (out.includes(secret)) {
      out = out.split(secret).join('[REDACTED]')
    }
  }

  // Scrub userinfo in URLs (e.g. https://user:pass@host/path or https://token@git.overleaf.com/...)
  out = out.replace(/:\/\/[^/@\s]+@/g, '://***@')
  // Scrub GitHub classic & fine-grained tokens
  out = out.replace(/\bgh[pousr]_[A-Za-z0-9]{36,}\b/g, '[REDACTED_GH_TOKEN]')
  out = out.replace(/\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, '[REDACTED_GH_PAT]')
  // Scrub Overleaf session cookies
  out = out.replace(/overleaf_session2=[^;\s]+/gi, 'overleaf_session2=[REDACTED]')
  // Scrub Authorization headers
  out = out.replace(/Authorization:\s*[^\r\n]+/gi, 'Authorization: [REDACTED]')

  return out
}
