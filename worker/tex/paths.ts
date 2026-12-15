import * as path from 'node:path'

/** Checks whether `target` is equal to or strictly inside `root` (local OS paths). */
export function isInside(root: string, target: string): boolean {
  const rel = path.relative(root, target)
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel))
}

/** Checks whether `target` is equal to or strictly inside `root` (POSIX remote paths). */
export function isInsidePosix(root: string, target: string): boolean {
  const rel = path.posix.relative(root, target)
  return rel === '' || (rel !== '..' && !rel.startsWith('../') && !path.posix.isAbsolute(rel))
}

/** Segments of a `/` or `\` relative path; null if absolute, contains NUL, or has `..`. */
export function relativeSegments(value: unknown): string[] | null {
  if (typeof value !== 'string' || value.includes('\0')) return null
  if (path.isAbsolute(value) || /^[\\/]|^[A-Za-z]:/.test(value)) return null
  const segments = value.split(/[\\/]+/).filter((segment) => segment !== '' && segment !== '.')
  return segments.includes('..') ? null : segments
}

/** Windows paths are case-insensitive; POSIX paths are exact. */
export const samePath = (a: string, b: string, forcePosix = false): boolean => {
  if (forcePosix || process.platform !== 'win32') {
    const p = forcePosix ? path.posix : path
    return p.normalize(a) === p.normalize(b)
  }
  return path.normalize(a).toLowerCase() === path.normalize(b).toLowerCase()
}

export function toPosixRel(from: string, to: string): string {
  return path.relative(from, to).split(path.sep).join('/')
}

const SENSITIVE_NAME = /^(?:\.env(?:\..*)?|id_rsa(?:\.pub)?|id_ed25519(?:\.pub)?|id_ecdsa(?:\.pub)?|.*\.pem|.*\.key|.*\.p12|.*\.pfx|\.npmrc|\.netrc)$/i

/** Rejects `.git/` paths, `.env*` secrets, and private key files from generic file RPCs. */
export function isSensitiveRelPath(rel: string): boolean {
  const parts = rel.split(/[\\/]+/).filter(Boolean)
  if (parts.some((p) => p === '.git' || p === '..')) return true
  const base = parts[parts.length - 1] ?? ''
  return SENSITIVE_NAME.test(base)
}

/** Normalizes an Orca host identifier to `'local'` when unset or local. */
export function normalizeHostKey(hostId?: string | null): string {
  return !hostId || hostId === 'local' ? 'local' : hostId
}

/**
 * Canonical project/build/cache identity key across local and remote SSH hosts.
 * Combines `hostKey`, `workspaceId` (if any), and canonical path with NUL separators
 * so identical filesystem paths on different hosts never collide.
 */
export function projectIdentityKey(
  hostKey: string,
  workspaceId: string | null | undefined,
  canonicalPath: string
): string {
  return `${normalizeHostKey(hostKey)}\0${workspaceId ?? ''}\0${canonicalPath}`
}

/** Parses a key created by `projectIdentityKey`, or returns null if malformed. */
export function parseProjectIdentityKey(
  key: string
): { hostKey: string; workspaceId: string | null; canonicalPath: string } | null {
  const first = key.indexOf('\0')
  if (first === -1) return null
  const second = key.indexOf('\0', first + 1)
  if (second === -1) return null
  const hostKey = key.slice(0, first)
  const ws = key.slice(first + 1, second)
  const canonicalPath = key.slice(second + 1)
  return {
    hostKey: normalizeHostKey(hostKey),
    workspaceId: ws || null,
    canonicalPath
  }
}
