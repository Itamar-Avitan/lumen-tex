// What Fix mode needs to know about the last build.

/** pdfTeX and XeTeX say "\write18 enabled", LuaTeX "system commands enabled", restricted or not. */
const ENABLED = /(?:\\write18|system commands) enabled/

/**
 * Whether the next compile could run commands. The engine log is the ground truth: a user's or remote
 * latexmkrc can turn shell escape on behind the setting. Without a log only the settings are known; the
 * report says `noLog` then, and Fix applies nothing.
 */
export function shellEscapePossible(settings: { shellEscape: unknown; trustRc: unknown }, log: string): boolean {
  return Boolean(settings.shellEscape) || Boolean(settings.trustRc) || ENABLED.test(log)
}

const WORTH = /^!|^[^\s:][^:]*:\d+: |Warning:|^(?:Over|Under)full|undefined/

/** The lines around each problem, then the end of the log. */
export function logExcerpt(log: string, max = 10_000): string {
  const lines = log.split(/\r?\n/)
  const keep: string[] = []
  let until = 0
  let size = 0
  for (let i = 0; i < lines.length && size < max * 0.7; i += 1) {
    if (WORTH.test(lines[i])) until = i + 4
    if (i >= until) continue
    keep.push(lines[i])
    size += lines[i].length + 1
  }
  return `${keep.join('\n').slice(0, max * 0.7)}\n[end of log]\n${log.slice(-max * 0.3)}`
}

/** Whether a queued build runs now: always while someone waits for its run number, else `max` in a row. */
export const rebuildAgain = (chain: number, max: number, requestedRun: number, finishedRun: number): boolean =>
  chain < max || requestedRun > finishedRun
