// Pure parts of Chat mode: what is sent, how a reply is split, and the guard for Apply.
import { scan, type HeadingConstruct } from '../latex/scan'

export type ReplaceKind = 'selection' | 'section'

/** The text a rewrite was made from. */
export interface ReplaceTarget {
  rel: string
  from: number
  text: string
}

export interface ContextBlock {
  kind: ReplaceKind | 'errors' | 'bib' | 'file' | 'outline' | 'log' | 'build'
  file?: string
  lines?: string
  text: string
}

export interface ChatTurn {
  role: 'user' | 'assistant'
  text: string
}

export const MAX_BLOCK_CHARS = 150_000
export const MAX_HISTORY_CHARS = 40_000

/** Stops document text from closing the tag it sits in. */
const fence = (text: string) => text.replace(/<\/(context|history|turn)\b/gi, '<\\/$1')

export function buildPrompt(message: string, context: readonly ContextBlock[], history: readonly ChatTurn[]): string {
  const parts: string[] = []
  const turns: string[] = []
  let used = 0
  for (let i = history.length - 1; i >= 0; i -= 1) {
    const turn = history[i]
    if (!turn.text) continue
    used += turn.text.length
    if (used > MAX_HISTORY_CHARS) break
    turns.unshift(`<turn role="${turn.role}">\n${fence(turn.text)}\n</turn>`)
  }
  if (turns.length) parts.push(`<history>\n${turns.join('\n')}\n</history>`)
  for (const block of context) {
    const attrs = [
      `kind="${block.kind}"`,
      ...(block.file ? [`file="${block.file.replace(/["<>\r\n]/g, '')}"`] : []),
      ...(block.lines ? [`lines="${block.lines}"`] : [])
    ]
    const cut = block.text.length > MAX_BLOCK_CHARS
    const text = cut ? `${block.text.slice(0, MAX_BLOCK_CHARS)}\n[truncated]` : block.text
    parts.push(`<context ${attrs.join(' ')}>\n${fence(text)}\n</context>`)
  }
  parts.push(message)
  return parts.join('\n\n')
}

/** The section (or subsection…) around `pos`: its heading up to the next one of the same or a higher level. */
export function sectionRange(text: string, pos: number): { from: number; to: number; title: string } | null {
  const headings = scan(text).constructs.filter((c): c is HeadingConstruct => c.kind === 'heading')
  let index = -1
  for (let i = 0; i < headings.length && headings[i].from <= pos; i += 1) index = i
  if (index < 0) return null
  const head = headings[index]
  const next = headings.slice(index + 1).find((h) => h.level <= head.level)
  const end = text.indexOf('\\end{document}', head.from)
  let to = Math.min(next ? next.from : text.length, end < 0 ? text.length : end)
  if (pos > to) return null
  to = head.from + text.slice(head.from, to).trimEnd().length
  return { from: head.from, to, title: text.slice(head.argFrom, head.argTo).trim() }
}

export function headingLines(text: string): string[] {
  return scan(text)
    .constructs.filter((c): c is HeadingConstruct => c.kind === 'heading')
    .map((h) => `${'  '.repeat(Math.max(0, h.level - 1))}${text.slice(h.argFrom, h.argTo).trim()}`)
}

export type ReplySegment =
  | { type: 'text'; text: string }
  | { type: 'code'; code: string; replace: ReplaceKind | null; closed: boolean }

/** Splits a reply into prose and fenced code blocks; an unfinished block is marked while it streams. */
export function parseReply(reply: string): ReplySegment[] {
  const out: ReplySegment[] = []
  let prose: string[] = []
  let block: { ticks: string; info: string; lines: string[] } | null = null
  const flushProse = () => {
    const text = prose.join('\n').trim()
    if (text) out.push({ type: 'text', text })
    prose = []
  }
  const flushBlock = (closed: boolean) => {
    const kind = /replace:(selection|section)/.exec(block!.info)?.[1] as ReplaceKind | undefined
    out.push({ type: 'code', code: block!.lines.join('\n'), replace: kind ?? null, closed })
    block = null
  }
  for (const line of reply.split('\n')) {
    const mark = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line)
    if (block) {
      if (mark && mark[1].startsWith(block.ticks) && !mark[2].trim()) flushBlock(true)
      else block.lines.push(line)
    } else if (mark) {
      flushProse()
      block = { ticks: mark[1], info: mark[2], lines: [] }
    } else prose.push(line)
  }
  if (block) flushBlock(false)
  else flushProse()
  return out
}

/**
 * Where a rewrite goes now, or null when the text it was made from has changed. Text that only
 * moved (and occurs once) is still the same text.
 */
export function locateTarget(doc: string, target: ReplaceTarget, code: string): { from: number; to: number; insert: string } | null {
  const { text } = target
  if (!text) return null
  let from = target.from
  if (doc.slice(from, from + text.length) !== text) {
    from = doc.indexOf(text)
    if (from < 0 || doc.indexOf(text, from + 1) >= 0) return null
  }
  // A selection of whole lines keeps its final newline.
  const insert = text.endsWith('\n') && !code.endsWith('\n') ? `${code}\n` : code
  // Already in place (a rewrite that keeps the original would otherwise be added twice).
  const at = insert.indexOf(text)
  if (insert !== text && at >= 0 && from >= at && doc.slice(from - at, from - at + insert.length) === insert) return null
  return { from, to: from + text.length, insert }
}

export const MENTIONS = ['section', 'file', 'errors', 'cite', 'outline'] as const
export type Mention = (typeof MENTIONS)[number]

/** Takes finished `@name` tokens out of the input; a token is finished once something follows it, or on send. */
export function takeMentions(value: string, sending = false): { value: string; mentions: Mention[] } {
  const mentions: Mention[] = []
  const tail = sending ? '(?=\\s|$|[,.;:!?])' : '(?=[\\s,.;:!?])'
  const pattern = new RegExp(`(^|\\s)@(${MENTIONS.join('|')})${tail} ?`, 'g')
  const rest = value.replace(pattern, (_all, lead: string, name: Mention) => {
    mentions.push(name)
    return lead
  })
  return { value: rest, mentions }
}
