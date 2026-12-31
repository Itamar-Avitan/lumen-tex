import assert from 'node:assert/strict'
import { test } from 'node:test'
import { history, undo } from '@codemirror/commands'
import { EditorState, type Transaction, type TransactionSpec } from '@codemirror/state'
import { trackChangesExtensions, trackedField, suggestingCompartment, resolveTracked } from '../editor/track-changes'
import { editSpec, fileNow } from './apply-edits'
import { parseEdits, planEdits, planRevert, undoRecords, type Change, type FileNow } from './edits'

const DOC = '\\section{Intro}\nThe cat sat on the mat, costing $5 \\& more.\nSame line.\nSame line.\n'
const block = (file: string, search: string, replace: string) =>
  `<<<<<<< SEARCH ${file}\n${search}\n=======\n${replace}\n>>>>>>> REPLACE`

function plan(reply: string, opts: { text?: string; sent?: string; readOnly?: boolean; pending?: FileNow['pending'] } = {}) {
  const sent = new Map([['main.tex', opts.sent ?? DOC]])
  return planEdits(parseEdits(reply), sent, (file) =>
    file === 'main.tex' ? { text: opts.text ?? DOC, readOnly: opts.readOnly ?? false, pending: opts.pending ?? [] } : null
  )
}
const reason = (reply: string, opts?: Parameters<typeof plan>[1]) => {
  const result = plan(reply, opts)
  assert.equal(result.ok, false, reply)
  return result.ok ? '' : `${result.refusal.reason}:${result.refusal.block}`
}
const apply = (text: string, changes: readonly Change[]) =>
  [...changes].reverse().reduce((t, c) => t.slice(0, c.from) + c.insert + t.slice(c.to), text)
const changesOf = (result: ReturnType<typeof plan>) => {
  assert.equal(result.ok, true)
  return result.ok ? (result.files.get('main.tex') ?? []) : []
}

test('blocks are parsed out of prose, wrapping fences and CRLF, keeping fences in the text', () => {
  const reply = `Here:\r\n\`\`\`latex\r\n${block('main.tex', 'a\r\n```\r\nb', '$x$\r\n\\\\ $&')}\r\n\`\`\`\r\nDone.`
  assert.deepEqual(parseEdits(reply), [
    { type: 'text', text: 'Here:' },
    { type: 'edit', file: 'main.tex', search: 'a\n```\nb', replace: '$x$\n\\\\ $&', closed: true, malformed: false },
    { type: 'text', text: 'Done.' }
  ])
})

test('replacements are literal and narrowed to the words that differ', () => {
  const changes = changesOf(plan(block('main.tex', 'The cat sat on the mat, costing $5 \\& more.', 'The cat sat on the rug, costing $5 \\& more.')))
  assert.equal(changes.length, 1)
  assert.equal(changes[0].insert, 'rug,')
  assert.equal(apply(DOC, changes), DOC.replace('mat,', 'rug,'))
  const dollar = changesOf(plan(block('main.tex', 'costing $5', 'costing $$ $& $1')))
  assert.equal(apply(DOC, dollar), DOC.replace('costing $5', () => 'costing $$ $& $1'))
})

test('a removed line takes its newline, and a no-op block changes nothing', () => {
  const gone = changesOf(plan(block('main.tex', '\\section{Intro}', '')))
  assert.equal(apply(DOC, gone), DOC.slice('\\section{Intro}\n'.length))
  assert.deepEqual(changesOf(plan(block('main.tex', 'The cat', 'The cat'))), [])
})

test('every refusal applies nothing and names the block', () => {
  const good = block('main.tex', 'The cat', 'A cat')
  assert.equal(reason(`${good}\n${block('main.tex', 'no such text', 'x')}`), 'missing:2')
  assert.equal(reason(block('main.tex', 'Same line.', 'x')), 'ambiguous:1')
  assert.equal(reason(good, { text: DOC.replace('The cat', 'The dog') }), 'changed:1')
  assert.equal(reason(good, { text: `${DOC}The cat` }), 'changed:1')
  assert.equal(reason(block('other.tex', 'The cat', 'x')), 'notSent:1')
  assert.equal(reason(block('../main.tex', 'The cat', 'x')), 'notSent:1')
  assert.equal(reason(block('new.tex', '', 'x')), 'malformed:1')
  assert.equal(reason(block('main.tex', '', 'x')), 'malformed:1')
  assert.equal(reason('<<<<<<< SEARCH main.tex\nThe cat\n=======\nA cat'), 'malformed:1')
  assert.equal(reason('<<<<<<< SEARCH\nThe cat\n=======\nA cat\n>>>>>>> REPLACE'), 'malformed:1')
  assert.equal(reason(block('main.tex', 'The cat', 'x\n=======\ny')), 'malformed:1')
  assert.equal(reason(good, { readOnly: true }), 'readOnly:1')
  assert.equal(reason(good, { pending: [{ from: DOC.indexOf('The'), to: DOC.indexOf('The') + 2 }] }), 'pending:1')
})

test('overlapping blocks are refused', () => {
  assert.equal(reason(`${block('main.tex', 'The cat', 'A cat')}\n${block('main.tex', 'The cat sat', 'One cat sat')}`), 'overlap:2')
})

test('Revert restores the old text, follows moved text, and refuses changed text', () => {
  const changes: Change[] = [
    { from: DOC.indexOf('cat'), to: DOC.indexOf('cat') + 3, insert: 'kitten' },
    { from: DOC.indexOf('mat'), to: DOC.indexOf('mat') + 3, insert: '' }
  ]
  const after = apply(DOC, changes)
  const records = undoRecords(DOC, changes)
  assert.equal(apply(after, planRevert(after, records)!), DOC)
  const moved = `% note\n${after}`
  assert.equal(apply(moved, planRevert(moved, records)!), `% note\n${DOC}`)
  assert.equal(planRevert(after.replace('kitten', 'kitty'), records), null)
})

const stateOf = (doc: string) =>
  EditorState.create({ doc, extensions: [history(), trackChangesExtensions, suggestingCompartment.of([])] })
const undone = (state: EditorState) => {
  let next = state
  undo({ state, dispatch: (tr: Transaction) => (next = tr.state) })
  return next
}

test('a direct write is one undo step and is not recorded as a suggestion', () => {
  const state = stateOf(DOC)
  const changes = changesOf(plan(`${block('main.tex', 'The cat', 'A dog')}\n${block('main.tex', 'the mat', 'a rug')}`))
  const next = state.update(editSpec(state, changes)).state
  assert.equal(next.doc.toString(), apply(DOC, changes))
  assert.equal(next.field(trackedField).list.length, 0)
  assert.equal(undone(next).doc.toString(), DOC)
})

test('suggestions carry the agent name, group per edit, and undo with the text', () => {
  const state = stateOf(DOC)
  const changes = changesOf(plan(`${block('main.tex', 'The cat', 'A dog')}\n${block('main.tex', 'the mat', 'a rug')}`))
  const next = state.update(editSpec(state, changes, 'Claude')).state
  const list = next.field(trackedField).list
  assert.deepEqual(list.map((r) => r.kind), ['delete', 'insert', 'delete', 'insert'])
  assert.equal(new Set(list.map((r) => r.groupId)).size, 2)
  assert.ok(list.every((r) => r.author === 'Claude'))
  assert.deepEqual(list.filter((r) => r.kind === 'insert').map((r) => next.doc.sliceString(r.from, r.to)), ['A dog', 'a rug'])
  assert.equal(fileNow(next, true).pending.length, 4)
  assert.equal(undone(next).field(trackedField).list.length, 0)
})

test('touching deletions are one group, so rejecting one by one cannot swap the lines back', () => {
  const doc = 'first\nsecond\nthird\nlast\n'
  const state = stateOf(doc)
  const changes = changesOf(plan(`${block('main.tex', 'second', '')}\n${block('main.tex', 'third', '')}`, { text: doc, sent: doc }))
  let next = state.update(editSpec(state, changes, 'Claude')).state
  const view = {
    get state() { return next },
    dispatch: (spec: TransactionSpec) => { next = next.update(spec).state }
  } as never
  const ids = next.field(trackedField).list.map((r) => r.id)
  for (const id of ids) resolveTracked(view, [id], 'reject')
  assert.equal(next.doc.toString(), doc)
})

test('the guard reads names without their backslash, and keeps lines the text already had', () => {
  const check = (before: string, search: string, replace: string) => {
    const reply = parseEdits(`<<<<<<< SEARCH main.tex\n${search}\n=======\n${replace}\n>>>>>>> REPLACE`)
    const result = planEdits(reply, new Map([['main.tex', before]]), () => ({ text: before, readOnly: false, pending: [] }), true)
    return result.ok ? '' : result.refusal.reason
  }
  for (const bad of [
    '\\csname write\\endcsname18{id}',
    '^^5cwrite18{id}',
    '\\input{"|id"}',
    '\\InputIfFileExists{|id}{}{}',
    '\\catcode`\\@=0',
    '\\scantokens{x}',
    '\\ExplSyntaxOn',
    '%!TeX program = lualatex',
    '\\usepackage{luacode}'
  ]) {
    assert.equal(check('hello\n', 'hello', bad), 'risky', bad)
  }
  assert.equal(check('hello\n', 'hello', '\\begin{tabular}{|c|c|}'), '')
  // A line that was already there may be repeated; another one may not ride along.
  const had = '\\csname a\\endcsname\nhello\n'
  assert.equal(check(had, '\\csname a\\endcsname\nhello', '\\csname a\\endcsname\nhi'), '')
  assert.equal(check(had, '\\csname a\\endcsname\nhello', '\\csname a\\endcsname\n\\csname write\\endcsname18{id}'), 'risky')
})

test('the guard refuses edits that would make Lumen compile with LuaLaTeX', () => {
  const run = (before: string, search: string, replace: string) => {
    const reply = parseEdits(`<<<<<<< SEARCH main.tex\n${search}\n=======\n${replace}\n>>>>>>> REPLACE`)
    const result = planEdits(reply, new Map([['main.tex', before]]), () => ({ text: before, readOnly: false, pending: [] }), true)
    return result.ok ? '' : result.refusal.reason
  }
  for (const name of ['luatexja', 'luacolor', 'luamplib', 'selnolig', 'luatexbase', 'luaotfload']) {
    assert.equal(run('hello\n', 'hello', `\\usepackage{amsmath,${name}}`), 'lua', name)
  }
  // Nothing risky is added here; uncommenting the line, or dropping the magic comment, switches the engine.
  assert.equal(run('% \\usepackage{selnolig}\n', '% \\usepackage', '\\usepackage'), 'lua')
  assert.equal(run('% !TEX program = pdflatex\n\\usepackage{selnolig}\n', '% !TEX program = pdflatex\n', ''), 'lua')
  // A paper already on LuaLaTeX stays editable.
  assert.equal(run('\\usepackage{selnolig}\nhello\n', 'hello', 'hi'), '')
})
