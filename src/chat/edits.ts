// Pure parts of Edit mode: the SEARCH/REPLACE format, the all-or-nothing plan, and the Revert guard.

export const EDIT_INSTRUCTIONS = `<edit-mode>
The user wants you to edit their files. This replaces the replace:selection / replace:section fences: do not use them.
Give every change as a block in exactly this form, naming the file on the first marker line:
<<<<<<< SEARCH main.tex
exact lines copied from that file
=======
the new lines
>>>>>>> REPLACE
Rules:
- Only edit files given in a <context kind="file" file="..."> block, and use that file name exactly.
- SEARCH must be an exact, contiguous copy of text in that file, long enough to occur only once.
- Every SEARCH refers to the file as given; blocks must not overlap. Keep each block small.
- You cannot create, delete or rename files. To insert text, SEARCH for a neighbouring line and repeat it in the replacement.
- Put a short explanation outside the blocks. If nothing should change, write no block.
</edit-mode>`

export type EditSegment =
  | { type: 'text'; text: string }
  | { type: 'edit'; file: string; search: string; replace: string; closed: boolean; malformed: boolean }

export interface Change {
  from: number
  to: number
  insert: string
}

export type EditReason =
  | 'malformed'
  | 'notSent'
  | 'readOnly'
  | 'missing'
  | 'ambiguous'
  | 'changed'
  | 'overlap'
  | 'pending'

export interface EditRefusal {
  reason: EditReason
  /** 1-based block number. */
  block: number
  file: string
}

export interface FileNow {
  text: string
  readOnly: boolean
  /** Ranges holding suggestions that are still pending. */
  pending: ReadonlyArray<{ from: number; to: number }>
}

const OPEN = /^<{7} SEARCH(?: +(.*?))? *$/
const DIVIDER = /^={7} *$/
const CLOSE = /^>{7} REPLACE *$/
const FENCE = /^ {0,3}(`{3,}|~{3,})[\w-]* *$/

/** Splits a reply into prose and edit blocks. Markers are whole lines, so fences inside the text are kept. */
export function parseEdits(reply: string): EditSegment[] {
  const out: EditSegment[] = []
  const lines = reply.replace(/\r\n?/g, '\n').split('\n')
  let prose: string[] = []
  let afterBlock = false
  const flush = (beforeBlock: boolean) => {
    // A code fence the model wrapped around a block is not part of the prose.
    if (afterBlock && prose.length && FENCE.test(prose[0])) prose.shift()
    if (beforeBlock) {
      while (prose.length && !prose[prose.length - 1].trim()) prose.pop()
      if (prose.length && FENCE.test(prose[prose.length - 1])) prose.pop()
    }
    const text = prose.join('\n').trim()
    if (text) out.push({ type: 'text', text })
    prose = []
  }
  for (let i = 0; i < lines.length; i += 1) {
    const open = OPEN.exec(lines[i])
    if (!open) {
      prose.push(lines[i])
      continue
    }
    flush(true)
    const search: string[] = []
    const replace: string[] = []
    let dividers = 0
    let closed = false
    let malformed = false
    for (i += 1; i < lines.length; i += 1) {
      if (CLOSE.test(lines[i])) {
        closed = true
        break
      }
      if (OPEN.test(lines[i])) malformed = true
      if (DIVIDER.test(lines[i])) dividers += 1
      else (dividers ? replace : search).push(lines[i])
    }
    const file = (open[1] ?? '').trim()
    out.push({
      type: 'edit',
      file,
      search: search.join('\n'),
      replace: replace.join('\n'),
      closed,
      malformed: malformed || dividers !== 1 || !closed || !file || !search.join('').trim()
    })
    afterBlock = true
  }
  flush(false)
  return out
}

/** The only place `needle` occurs; -1 when it does not, -2 when it occurs more than once. */
function only(text: string, needle: string): number {
  const at = text.indexOf(needle)
  if (at < 0) return -1
  return text.indexOf(needle, at + 1) < 0 ? at : -2
}

/** Narrows a change to the words that differ, so suggestions and highlights stay small. */
function narrow(from: number, before: string, after: string): Change {
  const max = Math.min(before.length, after.length)
  let head = 0
  while (head < max && before[head] === after[head]) head += 1
  while (head > 0 && !/\s/.test(before[head - 1])) head -= 1
  let tail = 0
  while (tail < max - head && before[before.length - 1 - tail] === after[after.length - 1 - tail]) tail += 1
  while (tail > 0 && !/\s/.test(before[before.length - tail])) tail -= 1
  return { from: from + head, to: from + before.length - tail, insert: after.slice(head, after.length - tail) }
}

/**
 * Where every block of a reply goes, per file, or why none may be applied. `sent` holds the files
 * that were sent whole; `now` is each of those files as it is at this moment.
 */
export function planEdits(
  segments: readonly EditSegment[],
  sent: ReadonlyMap<string, string>,
  now: (file: string) => FileNow | null
): { ok: true; files: Map<string, Change[]> } | { ok: false; refusal: EditRefusal } {
  const files = new Map<string, Change[]>()
  let block = 0
  for (const segment of segments) {
    if (segment.type !== 'edit') continue
    block += 1
    const { file, search, replace } = segment
    const no = (reason: EditReason) => ({ ok: false as const, refusal: { reason, block, file } })
    if (segment.malformed) return no('malformed')
    const original = sent.get(file)
    if (original === undefined) return no('notSent')
    const current = now(file)
    if (!current || current.readOnly) return no('readOnly')
    const inSent = only(original.replace(/\r\n?/g, '\n'), search)
    if (inSent < 0) return no(inSent === -1 ? 'missing' : 'ambiguous')
    const from = only(current.text, search)
    if (from < 0) return no('changed')
    let before = search
    // Removing whole lines takes their newline with them.
    const wholeLines = (from === 0 || current.text[from - 1] === '\n') && current.text[from + search.length] === '\n'
    if (!replace && wholeLines) before += '\n'
    if (before === replace) continue
    const change = narrow(from, before, replace)
    const changes = files.get(file) ?? []
    if (changes.some((c) => change.from === c.from || (change.from < c.to && c.from < change.to))) return no('overlap')
    if (current.pending.some((p) => p.from <= change.to && p.to >= change.from)) return no('pending')
    changes.push(change)
    files.set(file, changes)
  }
  for (const changes of files.values()) changes.sort((a, b) => a.from - b.from)
  return { ok: true, files }
}

/** What Revert needs for one applied change. `from` is its place in the edited file. */
export interface Undo {
  from: number
  before: string
  after: string
  pre: string
  post: string
}

const CONTEXT = 32

/** `changes` are sorted and in the coordinates of `before`. */
export function undoRecords(before: string, changes: readonly Change[]): Undo[] {
  let text = ''
  let cursor = 0
  const placed = changes.map((c) => {
    text += before.slice(cursor, c.from)
    const from = text.length
    text += c.insert
    cursor = c.to
    return { from, before: before.slice(c.from, c.to), after: c.insert }
  })
  text += before.slice(cursor)
  return placed.map((p) => ({
    ...p,
    pre: text.slice(Math.max(0, p.from - CONTEXT), p.from),
    post: text.slice(p.from + p.after.length, p.from + p.after.length + CONTEXT)
  }))
}

/**
 * The changes that put the old text back, or null when an edited place has changed since.
 * shortcut: typing within 32 characters of an edit also refuses; map positions through later changes if that bites.
 */
export function planRevert(doc: string, records: readonly Undo[]): Change[] | null {
  const out: Change[] = []
  for (const r of records) {
    const needle = r.pre + r.after + r.post
    let at = r.from - r.pre.length
    if (at < 0 || doc.slice(at, at + needle.length) !== needle) at = needle ? only(doc, needle) : -1
    if (at < 0) return null
    const from = at + r.pre.length
    out.push({ from, to: from + r.after.length, insert: r.before })
  }
  return out.sort((a, b) => a.from - b.from)
}
