// Pure parts of Chat mode: what is sent, how a reply is split, and the guard for Apply.
import { scan, type HeadingConstruct } from '../latex/scan'

export type ReplaceKind = 'selection' | 'section'

/** The text a rewrite was made from. */
export interface ReplaceTarget {
  rel: string
  from: number
  text: string
  /** The characters around it, which tell equal copies apart. */
  pre?: string
  post?: string
}

export const TARGET_CONTEXT_CHARS = 32
export const SLASH = ['shorten', 'formal', 'explain', 'cite', 'fix'] as const
export type Slash = (typeof SLASH)[number]

/** What a command asks of the model. /fix is not here: it runs Fix mode. */
export const SLASH_PROMPTS: Record<Exclude<Slash, 'fix'>, string> = {
  shorten: 'Make this text shorter and tighter. Keep its meaning, claims, citations, labels and LaTeX commands. Give the rewrite as a replacement.',
  formal: 'Rewrite this text in a more formal academic register. Keep its meaning, claims, citations, labels and LaTeX commands. Give the rewrite as a replacement.',
  explain: 'Explain this in plain words: what it says, and what any mathematics or notation in it means. Do not propose a replacement.',
  cite: 'Suggest where this text needs citations, using only keys that exist in the bibliography given here. Never invent a key or a reference; say which claims no listed entry supports.'
}

export function parseSlash(input: string): { command: Slash; rest: string } | null {
  const m = /^\/([a-z]+)(?:\s+([\s\S]*))?$/.exec(input.trim())
  const command = SLASH.find((c) => c === m?.[1])
  return command ? { command, rest: m![2] ?? '' } : null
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
/** All context blocks together. With history and instructions this stays under the worker's prompt cap. */
export const MAX_CONTEXT_CHARS = 480_000

/** The blocks that fit whole. One that does not is cut, or dropped when nothing is left; either way it was not sent. */
export function fitContext(context: readonly ContextBlock[]): { blocks: ContextBlock[]; whole: ContextBlock[] } {
  let left = MAX_CONTEXT_CHARS
  const blocks: ContextBlock[] = []
  const whole: ContextBlock[] = []
  for (const block of context) {
    const room = Math.min(left, MAX_BLOCK_CHARS)
    if (block.text.length <= room) {
      blocks.push(block)
      whole.push(block)
    } else if (room > 1000 || (room > 0 && left === MAX_CONTEXT_CHARS)) {
      blocks.push({ ...block, text: `${block.text.slice(0, room)}\n[truncated]` })
    } else continue
    left -= Math.min(block.text.length, room)
  }
  return { blocks, whole }
}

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
  for (const block of fitContext(context).blocks) {
    const attrs = [
      `kind="${block.kind}"`,
      ...(block.file ? [`file="${block.file.replace(/["<>\r\n]/g, '')}"`] : []),
      ...(block.lines ? [`lines="${block.lines}"`] : [])
    ]
    parts.push(`<context ${attrs.join(' ')}>\n${fence(block.text)}\n</context>`)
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
  const { pre = '', post = '' } = target
  const surrounded = (at: number) => doc.slice(Math.max(0, at - pre.length), at) === pre && doc.startsWith(post, at + text.length)
  let from = target.from
  if (!doc.startsWith(text, from) || !surrounded(from)) {
    const found: number[] = []
    // shortcut: a short text in a long paper has many copies; stopping at 1000 refuses, which is safe.
    for (let at = doc.indexOf(text); at >= 0 && found.length <= 1000; at = doc.indexOf(text, at + 1)) found.push(at)
    // Moved text that occurs once is the same text; among several, only the surroundings can tell.
    const same = found.length === 1 ? found : pre || post ? found.filter(surrounded) : []
    if (same.length !== 1 || found.length > 1000) return null
    from = same[0]
    // A short text that is now the only copy may be another one; one side must still match.
    const near = (pre && doc.slice(Math.max(0, from - pre.length), from) === pre) || (post && doc.startsWith(post, from + text.length))
    if (text.length < TARGET_CONTEXT_CHARS && (pre || post) && !near) return null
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
