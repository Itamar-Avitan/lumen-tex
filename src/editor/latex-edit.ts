// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Itamar Avitan and Lumen TeX contributors.

/**
 * Smart LaTeX editing utilities for CodeMirror 6:
 * - Toggleable LaTeX environment/brace auto-indentation (`indentService` + auto-dedent on `\end{...}`)
 * - Smart `Enter` inside list environments (`itemize`, `enumerate`, `description`, ...) with auto-`\item`
 *   and double-Enter escape on empty `\item`
 * - Re-indent Selection / Environment (`Mod-Alt-\`)
 * - Wrap Selection in `\begin{...}...\end{...}` with mirrored multi-cursor (`Mod-Alt-E`)
 * - Align Table / Alignment `&` Columns (`Mod-Alt-T`)
 * - Non-Latin keyboard fallback for `Mod-/` (`toggleComment`)
 */

import { completionStatus } from '@codemirror/autocomplete'
import { indentLess, indentMore, insertNewlineAndIndent, toggleComment } from '@codemirror/commands'
import { indentService, indentUnit } from '@codemirror/language'
import {
  Compartment,
  EditorSelection,
  type EditorState,
  type Extension,
  Facet,
  Prec,
  type StateCommand,
  type Text,
  type Transaction
} from '@codemirror/state'
import { EditorView, keymap } from '@codemirror/view'
import { isMacPlatform } from '../shortcuts'

export const smartIndentEnabled = Facet.define<boolean, boolean>({
  combine: (values) => (values.length > 0 ? values[values.length - 1] : true)
})

export const smartIndentCompartment = new Compartment()

/** Environments whose contents should NOT be indented relative to `\begin{...}`. */
const NO_INDENT_ENVS = new Set([
  'document',
  'verbatim',
  'verbatim*',
  'Verbatim',
  'Verbatim*',
  'lstlisting',
  'minted',
  'comment',
  'filecontents',
  'filecontents*'
])

/** Verbatim environments whose interior lines must never be modified by auto-indent or smart Enter. */
const VERBATIM_ENVS = new Set([
  'verbatim',
  'verbatim*',
  'Verbatim',
  'Verbatim*',
  'lstlisting',
  'minted',
  'comment',
  'filecontents',
  'filecontents*'
])

/** List environments where pressing Enter on `\begin{...}` or an `\item` line inserts the next `\item`. */
const LIST_ENVS = new Set([
  'itemize',
  'itemize*',
  'enumerate',
  'enumerate*',
  'description',
  'description*',
  'compactitem',
  'compactenum',
  'compactdesc',
  'asparaenum',
  'asparaitem',
  'inparaenum',
  'inparaitem',
  'tasks'
])

/** Environments that support `&` column alignment. */
export const ALIGNABLE_ENVS = new Set([
  'tabular',
  'tabular*',
  'tabularx',
  'tabulary',
  'longtable',
  'supertabular',
  'array',
  'align',
  'align*',
  'aligned',
  'alignat',
  'alignat*',
  'flalign',
  'flalign*',
  'eqnarray',
  'eqnarray*',
  'matrix',
  'pmatrix',
  'bmatrix',
  'Bmatrix',
  'vmatrix',
  'Vmatrix',
  'smallmatrix',
  'cases',
  'dcases',
  'rcases',
  'split',
  'gathered'
])

/** Strips unescaped `% ...` LaTeX comments from a single line. */
export function stripLatexLineComment(line: string): string {
  for (let i = 0; i < line.length; i += 1) {
    if (line[i] === '\\') {
      i += 1
      continue
    }
    if (line[i] === '%') return line.slice(0, i)
  }
  return line
}

function leadingWhitespace(line: string): string {
  const m = /^[ \t]*/.exec(line)
  return m ? m[0] : ''
}

function indentColumns(ws: string, tabSize: number): number {
  let cols = 0
  for (let i = 0; i < ws.length; i += 1) {
    if (ws[i] === '\t') cols += tabSize - (cols % tabSize)
    else cols += 1
  }
  return cols
}

function makeIndent(cols: number, unit: string, tabSize: number): string {
  const clamped = Math.max(0, Math.round(cols))
  if (clamped === 0) return ''
  if (unit === '\t') {
    const tabs = Math.floor(clamped / tabSize)
    const rem = clamped % tabSize
    return '\t'.repeat(tabs) + ' '.repeat(rem)
  }
  return ' '.repeat(clamped)
}

interface EnvFrame {
  name: string
  lineNumber: number
  indentCols: number
}

const ENV_TOKEN_RE = /\\(begin|end)\s*\{([^}\s]+)\}/g

/**
 * Computes the stack of open `\begin{...}` environments strictly BEFORE `beforeLineNumber` (1-based).
 * Uses a bounded scan window for speed on huge files while remaining accurate on standard LaTeX docs.
 */
export function openEnvironmentsBefore(doc: Text, beforeLineNumber: number, tabSize = 2): EnvFrame[] {
  const stack: EnvFrame[] = []
  const maxLine = Math.min(doc.lines, Math.max(0, beforeLineNumber - 1))
  for (let ln = 1; ln <= maxLine; ln += 1) {
    const raw = doc.line(ln).text
    const inVerbatim = stack.length > 0 && VERBATIM_ENVS.has(stack[stack.length - 1].name)
    const code = inVerbatim ? raw : stripLatexLineComment(raw)
    ENV_TOKEN_RE.lastIndex = 0
    let m: RegExpExecArray | null
    while ((m = ENV_TOKEN_RE.exec(code)) !== null) {
      const kind = m[1]
      const name = m[2]
      if (inVerbatim) {
        if (kind === 'end' && name === stack[stack.length - 1].name) {
          stack.pop()
          break
        }
        continue
      }
      if (kind === 'begin') {
        stack.push({
          name,
          lineNumber: ln,
          indentCols: indentColumns(leadingWhitespace(raw), tabSize)
        })
      } else if (kind === 'end') {
        for (let k = stack.length - 1; k >= 0; k -= 1) {
          if (stack[k].name === name) {
            stack.splice(k)
            break
          }
        }
      }
    }
  }
  return stack
}

/** Counts net unescaped `{` minus `}` and net `\[` minus `\]` on a comment-stripped line. */
function lineDelimiterDeltas(code: string): { braceDelta: number; displayMathDelta: number } {
  let braceDelta = 0
  let displayMathDelta = 0
  for (let i = 0; i < code.length; i += 1) {
    const ch = code[i]
    if (ch === '\\') {
      const next = code[i + 1]
      if (next === '[') displayMathDelta += 1
      else if (next === ']') displayMathDelta -= 1
      i += 1
      continue
    }
    if (ch === '{') braceDelta += 1
    else if (ch === '}') braceDelta -= 1
  }
  return { braceDelta, displayMathDelta }
}

/** Counts net `\begin{env}` minus `\end{env}` for indenting environments on a single comment-stripped line. */
function lineEnvIndentDelta(code: string): number {
  let delta = 0
  ENV_TOKEN_RE.lastIndex = 0
  let m: RegExpExecArray | null
  while ((m = ENV_TOKEN_RE.exec(code)) !== null) {
    const kind = m[1]
    const name = m[2]
    if (NO_INDENT_ENVS.has(name)) continue
    delta += kind === 'begin' ? 1 : -1
  }
  return delta
}

/**
 * Computes the desired indentation column count for line `lineNumber` (1-based) in `doc`,
 * or returns `null` when inside a verbatim environment (so verbatim content is untouched).
 */
export function computeLatexLineIndent(
  doc: Text,
  lineNumber: number,
  unitCols = 2,
  tabSize = 2
): number | null {
  if (lineNumber < 1 || lineNumber > doc.lines) return 0
  const envStackBefore = openEnvironmentsBefore(doc, lineNumber, tabSize)
  const currentRaw = doc.line(lineNumber).text
  const currentTrim = currentRaw.trimStart()

  // Never alter interior lines of a verbatim environment; only align its closing \end{verbatim}
  const topEnv = envStackBefore[envStackBefore.length - 1]
  if (topEnv && VERBATIM_ENVS.has(topEnv.name)) {
    const endMatch = /^\\end\s*\{([^}\s]+)\}/.exec(currentTrim)
    if (endMatch && endMatch[1] === topEnv.name) {
      return topEnv.indentCols
    }
    return null
  }

  // If this line starts with \end{env}, align directly with its matching \begin{env}
  const closingEnvMatch = /^\\end\s*\{([^}\s]+)\}/.exec(currentTrim)
  if (closingEnvMatch) {
    const closingName = closingEnvMatch[1]
    for (let k = envStackBefore.length - 1; k >= 0; k -= 1) {
      if (envStackBefore[k].name === closingName) {
        return envStackBefore[k].indentCols
      }
    }
  }

  // Find previous non-empty line
  let prevLn = lineNumber - 1
  while (prevLn >= 1 && doc.line(prevLn).text.trim() === '') {
    prevLn -= 1
  }
  if (prevLn < 1) return 0

  const prevRaw = doc.line(prevLn).text
  const prevCols = indentColumns(leadingWhitespace(prevRaw), tabSize)
  const prevCode = stripLatexLineComment(prevRaw)

  let target = prevCols

  // Environment opens on previous line increase indent
  const envDelta = lineEnvIndentDelta(prevCode)
  if (envDelta > 0) {
    target += envDelta * unitCols
  } else {
    // Also honor multi-line \[ ... \] and multi-line { ... } blocks when not balanced by env tokens
    const { braceDelta, displayMathDelta } = lineDelimiterDeltas(prevCode)
    if (displayMathDelta > 0) target += unitCols
    if (braceDelta > 0) target += unitCols
  }

  // Dedent when current line begins with closing delimiter `\]` or `}`
  if (/^\\\]/.test(currentTrim) || /^\}/.test(currentTrim)) {
    target = Math.max(0, target - unitCols)
  }

  return Math.max(0, target)
}

/** CodeMirror `indentService` for LaTeX documents. */
export const latexIndentService: Extension = indentService.of((context, pos) => {
  const { state } = context
  const doc = state.doc
  const line = doc.lineAt(Math.max(0, Math.min(doc.length, pos)))
  const unit = state.facet(indentUnit)
  const tabSize = state.tabSize
  const unitCols = Math.max(1, indentColumns(unit, tabSize))
  return computeLatexLineIndent(doc, line.number, unitCols, tabSize)
})

function envStackAtPos(doc: Text, pos: number, tabSize: number): EnvFrame[] {
  const line = doc.lineAt(pos)
  const stack = openEnvironmentsBefore(doc, line.number, tabSize)
  const beforeCursor = line.text.slice(0, pos - line.from)
  const inVerbatim = stack.length > 0 && VERBATIM_ENVS.has(stack[stack.length - 1].name)
  const code = inVerbatim ? beforeCursor : stripLatexLineComment(beforeCursor)
  ENV_TOKEN_RE.lastIndex = 0
  let m: RegExpExecArray | null
  while ((m = ENV_TOKEN_RE.exec(code)) !== null) {
    const kind = m[1]
    const name = m[2]
    if (inVerbatim) {
      if (kind === 'end' && name === stack[stack.length - 1].name) {
        stack.pop()
        break
      }
      continue
    }
    if (kind === 'begin') {
      stack.push({
        name,
        lineNumber: line.number,
        indentCols: indentColumns(leadingWhitespace(line.text), tabSize)
      })
    } else if (kind === 'end') {
      for (let k = stack.length - 1; k >= 0; k -= 1) {
        if (stack[k].name === name) {
          stack.splice(k)
          break
        }
      }
    }
  }
  return stack
}

function listItemTemplate(envName: string): { text: string; cursorOffset: number } {
  const base = envName.replace(/\*$/, '')
  if (base === 'description' || base === 'compactdesc') {
    return { text: '\\item[] ', cursorOffset: 6 }
  }
  if (base === 'tasks') {
    return { text: '\\task ', cursorOffset: 6 }
  }
  return { text: '\\item ', cursorOffset: 6 }
}

/**
 * Smart `Enter` for LaTeX when `smartIndentEnabled` is true:
 * 1. Splits `\begin{env}|\end{env}` cleanly onto 3 lines with body indent (and `\item ` for lists).
 * 2. Inside list environments (`itemize`, `enumerate`, `description`, `tasks`, ...):
 *    - Double-Enter on an empty `\item` (or `\item[]` / `\task`) clears the empty prefix instead of trapping the user.
 *    - Enter after `\begin{list}` or on a non-empty `\item ...` line inserts the next indented `\item `.
 * 3. Otherwise delegates to `insertNewlineAndIndent` using `latexIndentService`.
 */
export const smartLatexEnter: StateCommand = ({ state, dispatch }) => {
  if (state.readOnly) return false
  if (completionStatus(state) === 'active') return false
  if (!state.facet(smartIndentEnabled)) {
    // Plain newline without auto-indentation when Smart Auto-Indent is toggled off
    const changes = state.changeByRange((range) => ({
      changes: { from: range.from, to: range.to, insert: state.lineBreak },
      range: EditorSelection.cursor(range.from + 1)
    }))
    dispatch(state.update(changes, { scrollIntoView: true, userEvent: 'input' }))
    return true
  }

  const sel = state.selection
  if (sel.ranges.length !== 1 || !sel.main.empty) {
    return insertNewlineAndIndent({ state, dispatch })
  }

  const pos = sel.main.head
  const doc = state.doc
  const line = doc.lineAt(pos)
  const before = line.text.slice(0, pos - line.from)
  const after = line.text.slice(pos - line.from)
  const unit = state.facet(indentUnit)
  const tabSize = state.tabSize
  const unitCols = Math.max(1, indentColumns(unit, tabSize))
  const lb = state.lineBreak

  const envStack = envStackAtPos(doc, pos, tabSize)
  const topEnv = envStack[envStack.length - 1]

  // Never inject indentation or \item inside verbatim environments
  if (topEnv && VERBATIM_ENVS.has(topEnv.name)) {
    const ws = leadingWhitespace(line.text)
    dispatch(
      state.update({
        changes: { from: pos, to: pos, insert: `${lb}${ws}` },
        selection: { anchor: pos + 1 + ws.length },
        scrollIntoView: true,
        userEvent: 'input'
      })
    )
    return true
  }

  // Case 1: Cursor between \begin{env} and \end{env} on the same line
  const beginBefore = /\\begin\s*\{([^}\s]+)\}(?:\[[^\]]*\])?(?:\{[^}]*\})?\s*$/.exec(stripLatexLineComment(before))
  const endAfter = /^\s*\\end\s*\{([^}\s]+)\}/.exec(after)
  if (beginBefore && endAfter && beginBefore[1] === endAfter[1]) {
    const envName = beginBefore[1]
    const baseIndent = leadingWhitespace(line.text)
    const bodyIndent = NO_INDENT_ENVS.has(envName)
      ? baseIndent
      : makeIndent(indentColumns(baseIndent, tabSize) + unitCols, unit, tabSize)
    const afterTrimmed = after.trimStart()
    const afterTrimDelta = after.length - afterTrimmed.length
    if (LIST_ENVS.has(envName)) {
      const tpl = listItemTemplate(envName)
      const inserted = `${lb}${bodyIndent}${tpl.text}${lb}${baseIndent}`
      dispatch(
        state.update({
          changes: { from: pos, to: pos + afterTrimDelta, insert: inserted },
          selection: { anchor: pos + 1 + bodyIndent.length + tpl.cursorOffset },
          scrollIntoView: true,
          userEvent: 'input'
        })
      )
      return true
    }
    const inserted = `${lb}${bodyIndent}${lb}${baseIndent}`
    dispatch(
      state.update({
        changes: { from: pos, to: pos + afterTrimDelta, insert: inserted },
        selection: { anchor: pos + 1 + bodyIndent.length },
        scrollIntoView: true,
        userEvent: 'input'
      })
    )
    return true
  }

  // Case 2: Inside a list environment
  if (topEnv && LIST_ENVS.has(topEnv.name)) {
    const tpl = listItemTemplate(topEnv.name)
    const trimmedAfter = after.trim()

    // 2a: Empty \item / \item[] / \task -> clear the empty item prefix (double-Enter escape)
    if (trimmedAfter === '' && /^\s*\\(?:item(?:\[\s*\])?|task)\s*$/.test(before)) {
      const ws = leadingWhitespace(line.text)
      dispatch(
        state.update({
          changes: { from: line.from, to: line.to, insert: ws },
          selection: { anchor: line.from + ws.length },
          scrollIntoView: true,
          userEvent: 'input'
        })
      )
      return true
    }

    // 2b: Directly after \begin{itemize} / \begin{enumerate} / \begin{description} (with optional [...] args)
    if (beginBefore && beginBefore[1] === topEnv.name && trimmedAfter === '') {
      const bodyIndent = makeIndent(topEnv.indentCols + unitCols, unit, tabSize)
      const inserted = `${lb}${bodyIndent}${tpl.text}`
      dispatch(
        state.update({
          changes: { from: pos, to: pos, insert: inserted },
          selection: { anchor: pos + 1 + bodyIndent.length + tpl.cursorOffset },
          scrollIntoView: true,
          userEvent: 'input'
        })
      )
      return true
    }

    // 2c: On a non-empty \item / \task line -> insert a new aligned \item on the next line
    const itemLineMatch = /^([ \t]*)\\(?:item(?:\[[^\]]*\])?|task)(?=\s|$)/.exec(before)
    if (itemLineMatch) {
      const itemIndent = itemLineMatch[1]
      const inserted = `${lb}${itemIndent}${tpl.text}`
      dispatch(
        state.update({
          changes: { from: pos, to: pos, insert: inserted },
          selection: { anchor: pos + 1 + itemIndent.length + tpl.cursorOffset },
          scrollIntoView: true,
          userEvent: 'input'
        })
      )
      return true
    }
  }

  // Case 3: Standard smart newline & indent via latexIndentService
  const nextIndentCols = computeNextLineIndent(doc, pos, unitCols, tabSize)
  if (nextIndentCols !== null) {
    const nextIndent = makeIndent(nextIndentCols, unit, tabSize)
    const leadingAfterSpaces = /^[ \t]*/.exec(after)?.[0].length ?? 0
    dispatch(
      state.update({
        changes: { from: pos, to: pos + leadingAfterSpaces, insert: `${lb}${nextIndent}` },
        selection: { anchor: pos + 1 + nextIndent.length },
        scrollIntoView: true,
        userEvent: 'input'
      })
    )
    return true
  }

  return insertNewlineAndIndent({ state, dispatch })
}

/** Computes the indent column count for a newly split line created by pressing Enter at `pos`. */
function computeNextLineIndent(doc: Text, pos: number, unitCols: number, tabSize: number): number | null {
  const line = doc.lineAt(pos)
  const before = line.text.slice(0, pos - line.from)
  const afterTrim = line.text.slice(pos - line.from).trimStart()

  // If the current line is blank before cursor, inherit indentation of previous non-empty line
  const sourceLine = before.trim() === '' ? findPrevNonEmptyLineText(doc, line.number - 1) : before
  if (sourceLine === null) return 0

  const baseCols = indentColumns(leadingWhitespace(sourceLine), tabSize)
  const code = stripLatexLineComment(sourceLine)
  let target = baseCols

  const envDelta = lineEnvIndentDelta(code)
  if (envDelta > 0) {
    target += envDelta * unitCols
  } else {
    const { braceDelta, displayMathDelta } = lineDelimiterDeltas(code)
    if (displayMathDelta > 0) target += unitCols
    if (braceDelta > 0) target += unitCols
  }

  if (/^\\end\s*\{([^}\s]+)\}/.test(afterTrim)) {
    const envName = /^\\end\s*\{([^}\s]+)\}/.exec(afterTrim)![1]
    if (!NO_INDENT_ENVS.has(envName)) {
      const stack = envStackAtPos(doc, pos, tabSize)
      for (let k = stack.length - 1; k >= 0; k -= 1) {
        if (stack[k].name === envName) return stack[k].indentCols
      }
      target = Math.max(0, target - unitCols)
    }
  } else if (/^\\\]/.test(afterTrim) || /^\}/.test(afterTrim)) {
    target = Math.max(0, target - unitCols)
  }

  return Math.max(0, target)
}

function findPrevNonEmptyLineText(doc: Text, startLine: number): string | null {
  for (let ln = startLine; ln >= 1; ln -= 1) {
    const txt = doc.line(ln).text
    if (txt.trim() !== '') return txt
  }
  return null
}

/** Plain indented newline without auto-inserting `\item` (bound to `Shift-Enter`). */
export const plainIndentedNewline: StateCommand = ({ state, dispatch }) => {
  if (state.readOnly) return false
  if (completionStatus(state) === 'active') return false
  if (!state.facet(smartIndentEnabled)) {
    const changes = state.changeByRange((range) => ({
      changes: { from: range.from, to: range.to, insert: state.lineBreak },
      range: EditorSelection.cursor(range.from + 1)
    }))
    dispatch(state.update(changes, { scrollIntoView: true, userEvent: 'input' }))
    return true
  }
  const sel = state.selection
  if (sel.ranges.length !== 1 || !sel.main.empty) {
    return insertNewlineAndIndent({ state, dispatch })
  }
  const pos = sel.main.head
  const line = state.doc.lineAt(pos)
  const ws = leadingWhitespace(line.text)
  dispatch(
    state.update({
      changes: { from: pos, to: pos, insert: `${state.lineBreak}${ws}` },
      selection: { anchor: pos + 1 + ws.length },
      scrollIntoView: true,
      userEvent: 'input'
    })
  )
  return true
}

/**
 * Auto-dedents a line as soon as the user finishes typing `\end{...}` (when `smartIndentEnabled` is true).
 */
const autoDedentClosingEnvPlugin = EditorView.updateListener.of((update) => {
  if (!update.docChanged || update.state.readOnly) return
  if (!update.state.facet(smartIndentEnabled)) return
  const isTyping = update.transactions.some((tr: Transaction) => tr.isUserEvent('input.type'))
  if (!isTyping) return
  const sel = update.state.selection
  if (sel.ranges.length !== 1 || !sel.main.empty) return

  const pos = sel.main.head
  const line = update.state.doc.lineAt(pos)
  if (pos !== line.to) return
  const m = /^([ \t]+)\\end\s*\{([^}\s]+)\}$/.exec(line.text)
  if (!m) return

  const unit = update.state.facet(indentUnit)
  const tabSize = update.state.tabSize
  const unitCols = Math.max(1, indentColumns(unit, tabSize))
  const desiredCols = computeLatexLineIndent(update.state.doc, line.number, unitCols, tabSize)
  if (desiredCols === null) return
  const currentWs = m[1]
  const currentCols = indentColumns(currentWs, tabSize)
  if (desiredCols >= currentCols) return

  const desiredWs = makeIndent(desiredCols, unit, tabSize)
  update.view.dispatch({
    changes: { from: line.from, to: line.from + currentWs.length, insert: desiredWs },
    userEvent: 'input.indent'
  })
})

/**
 * Re-indents all lines in the active selection (or the enclosing environment / current line if selection is empty).
 * Works cleanly even when live Smart Auto-Indent on Enter is toggled OFF.
 */
export const reindentLatexSelection: StateCommand = ({ state, dispatch }) => {
  if (state.readOnly) return false
  const doc = state.doc
  const unit = state.facet(indentUnit)
  const tabSize = state.tabSize
  const unitCols = Math.max(1, indentColumns(unit, tabSize))

  const main = state.selection.main
  let firstLine = doc.lineAt(main.from).number
  let lastLine = doc.lineAt(main.to).number

  // If selection ends right at col 0 of a subsequent line, don't pull that untouched line in
  if (!main.empty && main.to === doc.line(lastLine).from && lastLine > firstLine) {
    lastLine -= 1
  }

  // When cursor has no selection, expand to the enclosing non-document environment if inside one
  if (main.empty) {
    const stack = openEnvironmentsBefore(doc, firstLine, tabSize)
    // Also check if cursor is right on a \begin{env} line
    const curLineCode = stripLatexLineComment(doc.line(firstLine).text)
    const beginHere = /^\s*\\begin\s*\{([^}\s]+)\}/.exec(curLineCode)
    let targetEnvName: string | null = null
    let targetStartLine = firstLine
    if (beginHere && !NO_INDENT_ENVS.has(beginHere[1])) {
      targetEnvName = beginHere[1]
      targetStartLine = firstLine
    } else {
      for (let k = stack.length - 1; k >= 0; k -= 1) {
        if (!NO_INDENT_ENVS.has(stack[k].name)) {
          targetEnvName = stack[k].name
          targetStartLine = stack[k].lineNumber
          break
        }
      }
    }
    if (targetEnvName) {
      let depth = 0
      let foundEnd = -1
      for (let ln = targetStartLine; ln <= doc.lines; ln += 1) {
        const code = stripLatexLineComment(doc.line(ln).text)
        ENV_TOKEN_RE.lastIndex = 0
        let m: RegExpExecArray | null
        while ((m = ENV_TOKEN_RE.exec(code)) !== null) {
          if (m[2] !== targetEnvName) continue
          if (m[1] === 'begin') depth += 1
          else {
            depth -= 1
            if (depth === 0) {
              foundEnd = ln
              break
            }
          }
        }
        if (foundEnd > 0) break
      }
      if (foundEnd >= targetStartLine) {
        firstLine = targetStartLine
        lastLine = foundEnd
      }
    }
  }

  // Walk sequentially from firstLine..lastLine tracking adjusted line indents in a virtual shadow array
  const stack = openEnvironmentsBefore(doc, firstLine, tabSize)
  const changes: Array<{ from: number; to: number; insert: string }> = []
  let prevCols = 0
  let prevCode = ''

  // Seed prevCols / prevCode from the last non-empty line before firstLine
  for (let ln = firstLine - 1; ln >= 1; ln -= 1) {
    const t = doc.line(ln).text
    if (t.trim() !== '') {
      prevCols = indentColumns(leadingWhitespace(t), tabSize)
      prevCode = stripLatexLineComment(t)
      break
    }
  }

  for (let ln = firstLine; ln <= lastLine; ln += 1) {
    const lineObj = doc.line(ln)
    const raw = lineObj.text
    const trimmed = raw.trimStart()
    const currentWs = leadingWhitespace(raw)
    const topEnv = stack[stack.length - 1]
    const inVerbatim = Boolean(topEnv && VERBATIM_ENVS.has(topEnv.name))

    if (trimmed === '') {
      // Clear trailing whitespace on completely blank lines inside selection
      if (raw.length > 0) {
        changes.push({ from: lineObj.from, to: lineObj.to, insert: '' })
      }
      continue
    }

    let desiredCols: number | null = null
    const closingEnvMatch = /^\\end\s*\{([^}\s]+)\}/.exec(trimmed)

    if (inVerbatim) {
      if (closingEnvMatch && closingEnvMatch[1] === topEnv!.name) {
        desiredCols = topEnv!.indentCols
      }
    } else if (closingEnvMatch) {
      const closingName = closingEnvMatch[1]
      for (let k = stack.length - 1; k >= 0; k -= 1) {
        if (stack[k].name === closingName) {
          desiredCols = stack[k].indentCols
          break
        }
      }
      if (desiredCols === null) {
        desiredCols = Math.max(0, prevCols - (NO_INDENT_ENVS.has(closingName) ? 0 : unitCols))
      }
    } else if (prevCode === '') {
      desiredCols = 0
    } else {
      let target = prevCols
      const envDelta = lineEnvIndentDelta(prevCode)
      if (envDelta > 0) {
        target += envDelta * unitCols
      } else {
        const { braceDelta, displayMathDelta } = lineDelimiterDeltas(prevCode)
        if (displayMathDelta > 0) target += unitCols
        if (braceDelta > 0) target += unitCols
      }
      if (/^\\\]/.test(trimmed) || /^\}/.test(trimmed)) {
        target = Math.max(0, target - unitCols)
      }
      desiredCols = Math.max(0, target)
    }

    let effectiveCols = indentColumns(currentWs, tabSize)
    if (desiredCols !== null) {
      const desiredWs = makeIndent(desiredCols, unit, tabSize)
      if (desiredWs !== currentWs) {
        changes.push({ from: lineObj.from, to: lineObj.from + currentWs.length, insert: desiredWs })
      }
      effectiveCols = desiredCols
    }

    // Update environment stack using the new effective indent for any \begin{...} on this line
    const code = inVerbatim ? raw : stripLatexLineComment(raw)
    ENV_TOKEN_RE.lastIndex = 0
    let m: RegExpExecArray | null
    while ((m = ENV_TOKEN_RE.exec(code)) !== null) {
      const kind = m[1]
      const name = m[2]
      if (inVerbatim) {
        if (kind === 'end' && name === topEnv!.name) {
          stack.pop()
          break
        }
        continue
      }
      if (kind === 'begin') {
        stack.push({ name, lineNumber: ln, indentCols: effectiveCols })
      } else if (kind === 'end') {
        for (let k = stack.length - 1; k >= 0; k -= 1) {
          if (stack[k].name === name) {
            stack.splice(k)
            break
          }
        }
      }
    }

    prevCols = effectiveCols
    prevCode = inVerbatim ? '' : stripLatexLineComment(trimmed)
  }

  if (changes.length === 0) return true
  dispatch(state.update({ changes, scrollIntoView: true, userEvent: 'input.indent' }))
  return true
}

/**
 * Wraps the current selection (or inserts an empty block at the cursor) in
 * `\begin{environment} ... \end{environment}`, selecting BOTH `environment` names
 * simultaneously with multi-cursor so typing renames open & close together.
 */
export function wrapInEnvironment(view: EditorView, defaultEnv = 'environment'): boolean {
  const { state } = view
  if (state.readOnly) return false

  const unit = state.facet(indentUnit)
  const lb = state.lineBreak
  const main = state.selection.main
  const openPrefix = '\\begin{'
  const closePrefix = '\\end{'

  if (main.empty) {
    const line = state.doc.lineAt(main.head)
    const baseIndent = leadingWhitespace(line.text)
    const bodyIndent = `${baseIndent}${unit}`
    const onBlankLine = line.text.trim() === ''
    const replaceFrom = onBlankLine ? line.from : line.to
    const replaceTo = line.to
    const leadingBreak = onBlankLine ? '' : lb
    const inserted =
      `${leadingBreak}${baseIndent}${openPrefix}${defaultEnv}}${lb}` +
      `${bodyIndent}${lb}` +
      `${baseIndent}${closePrefix}${defaultEnv}}`

    const openNameStart = replaceFrom + leadingBreak.length + baseIndent.length + openPrefix.length
    const openNameEnd = openNameStart + defaultEnv.length
    const closeNameStart =
      openNameEnd + 1 + lb.length + bodyIndent.length + lb.length + baseIndent.length + closePrefix.length
    const closeNameEnd = closeNameStart + defaultEnv.length

    view.dispatch({
      changes: { from: replaceFrom, to: replaceTo, insert: inserted },
      selection: EditorSelection.create(
        [EditorSelection.range(openNameStart, openNameEnd), EditorSelection.range(closeNameStart, closeNameEnd)],
        0
      ),
      scrollIntoView: true,
      userEvent: 'input.format'
    })
    view.focus()
    return true
  }

  const firstLine = state.doc.lineAt(main.from)
  let lastLine = state.doc.lineAt(main.to)
  if (main.to === lastLine.from && lastLine.number > firstLine.number) {
    lastLine = state.doc.line(lastLine.number - 1)
  }

  const selectedLines: string[] = []
  let minIndent = Infinity
  for (let ln = firstLine.number; ln <= lastLine.number; ln += 1) {
    const t = state.doc.line(ln).text
    selectedLines.push(t)
    if (t.trim() !== '') {
      minIndent = Math.min(minIndent, leadingWhitespace(t).length)
    }
  }
  const baseIndent = Number.isFinite(minIndent)
    ? leadingWhitespace(selectedLines.find((l) => l.trim() !== '') ?? '').slice(0, minIndent)
    : leadingWhitespace(firstLine.text)

  const indentedBody = selectedLines.map((l) => (l.trim() === '' ? '' : `${unit}${l}`)).join(lb)
  const inserted =
    `${baseIndent}${openPrefix}${defaultEnv}}${lb}` +
    `${indentedBody}${lb}` +
    `${baseIndent}${closePrefix}${defaultEnv}}`

  const openNameStart = firstLine.from + baseIndent.length + openPrefix.length
  const openNameEnd = openNameStart + defaultEnv.length
  const closeNameStart =
    openNameEnd + 1 + lb.length + indentedBody.length + lb.length + baseIndent.length + closePrefix.length
  const closeNameEnd = closeNameStart + defaultEnv.length

  view.dispatch({
    changes: { from: firstLine.from, to: lastLine.to, insert: inserted },
    selection: EditorSelection.create(
      [EditorSelection.range(openNameStart, openNameEnd), EditorSelection.range(closeNameStart, closeNameEnd)],
      0
    ),
    scrollIntoView: true,
    userEvent: 'input.format'
  })
  view.focus()
  return true
}

/** Splits a LaTeX row on unescaped `&` outside `{...}` braces and before unescaped `%` comments. */
function splitUnescapedAmpersands(code: string): string[] {
  const cells: string[] = []
  let start = 0
  let braceDepth = 0
  for (let i = 0; i < code.length; i += 1) {
    const ch = code[i]
    if (ch === '\\') {
      i += 1
      continue
    }
    if (ch === '{') braceDepth += 1
    else if (ch === '}' && braceDepth > 0) braceDepth -= 1
    else if (ch === '&' && braceDepth === 0) {
      cells.push(code.slice(start, i))
      start = i + 1
    }
  }
  cells.push(code.slice(start))
  return cells
}

/** Separates code, trailing row terminator (`\\`, `\\[4pt]`, `\tabularnewline`), and trailing `% comment`. */
function parseTableRow(rawLine: string): {
  indent: string
  cells: string[]
  rowEnd: string
  comment: string
  alignable: boolean
} {
  const indent = leadingWhitespace(rawLine)
  const rest = rawLine.slice(indent.length)

  // Separate comment (respecting \%)
  let commentIdx = -1
  for (let i = 0; i < rest.length; i += 1) {
    if (rest[i] === '\\') {
      i += 1
      continue
    }
    if (rest[i] === '%') {
      commentIdx = i
      break
    }
  }
  const codePart = (commentIdx >= 0 ? rest.slice(0, commentIdx) : rest).trimEnd()
  const comment = commentIdx >= 0 ? rest.slice(commentIdx) : ''

  // Skip structural/rule-only lines, empty lines, and \multicolumn rows (to avoid skewing regular column widths)
  if (
    !codePart ||
    /^\\(?:toprule|midrule|bottomrule|hline|cline\b|cmidrule\b|addlinespace\b|begin\b|end\b|caption\b|label\b|centering\b)/.test(
      codePart
    ) ||
    /\\multicolumn\b/.test(codePart)
  ) {
    return { indent, cells: [], rowEnd: '', comment, alignable: false }
  }

  // Extract optional trailing \\[...] or \tabularnewline (plus optional trailing \hline)
  const endMatch = /(\\\*(?:\[[^\]]*\])?|\\\\(?:\*?(?:\[[^\]]*\])?)?|\\tabularnewline)(?:\s*\\hline)?\s*$/.exec(
    codePart
  )
  const rowEnd = endMatch ? endMatch[0].trim() : ''
  const body = endMatch ? codePart.slice(0, endMatch.index).trimEnd() : codePart

  const rawCells = splitUnescapedAmpersands(body)
  if (rawCells.length < 2) {
    return { indent, cells: [], rowEnd: '', comment, alignable: false }
  }

  return {
    indent,
    cells: rawCells.map((c) => c.trim()),
    rowEnd,
    comment,
    alignable: true
  }
}

/** Finds the line range `[startLine, endLine]` (1-based, inclusive) of the enclosing alignable environment, if any. */
export function findEnclosingAlignableRange(
  doc: Text,
  pos: number,
  tabSize = 2
): { envName: string; bodyStartLine: number; bodyEndLine: number } | null {
  const line = doc.lineAt(pos)
  const stack = openEnvironmentsBefore(doc, line.number, tabSize)

  // Check if cursor is on the \begin{tabular} line itself
  const curCode = stripLatexLineComment(line.text)
  const curBegin = /\\begin\s*\{([^}\s]+)\}/.exec(curCode)
  let target: { name: string; startLine: number } | null = null
  if (curBegin && ALIGNABLE_ENVS.has(curBegin[1])) {
    target = { name: curBegin[1], startLine: line.number }
  } else {
    for (let k = stack.length - 1; k >= 0; k -= 1) {
      if (ALIGNABLE_ENVS.has(stack[k].name)) {
        target = { name: stack[k].name, startLine: stack[k].lineNumber }
        break
      }
    }
  }
  if (!target) return null

  let depth = 0
  let endLine = -1
  for (let ln = target.startLine; ln <= doc.lines; ln += 1) {
    const code = stripLatexLineComment(doc.line(ln).text)
    ENV_TOKEN_RE.lastIndex = 0
    let m: RegExpExecArray | null
    while ((m = ENV_TOKEN_RE.exec(code)) !== null) {
      if (m[2] !== target.name) continue
      if (m[1] === 'begin') depth += 1
      else {
        depth -= 1
        if (depth === 0) {
          endLine = ln
          break
        }
      }
    }
    if (endLine > 0) break
  }

  if (endLine <= target.startLine + 1) return null
  return {
    envName: target.name,
    bodyStartLine: target.startLine + 1,
    bodyEndLine: endLine - 1
  }
}

/**
 * Formats and aligns `&` columns (and trailing `\\`) in the enclosing LaTeX table/align environment,
 * or across the selected lines if a multi-line selection containing `&` is active.
 * Returns `true` if an alignable block was found (even if already aligned), `false` otherwise.
 */
export function alignTableColumns(view: EditorView): boolean {
  const { state } = view
  if (state.readOnly) return false
  const doc = state.doc
  const main = state.selection.main

  let startLine: number
  let endLine: number

  const enclosing = findEnclosingAlignableRange(doc, main.head, state.tabSize)
  if (enclosing) {
    startLine = enclosing.bodyStartLine
    endLine = enclosing.bodyEndLine
  } else if (!main.empty) {
    startLine = doc.lineAt(main.from).number
    endLine = doc.lineAt(main.to).number
    if (main.to === doc.line(endLine).from && endLine > startLine) endLine -= 1
  } else {
    return false
  }

  const parsed: Array<{
    ln: number
    from: number
    to: number
    raw: string
    info: ReturnType<typeof parseTableRow>
  }> = []

  const colWidths: number[] = []
  let alignableRows = 0

  for (let ln = startLine; ln <= endLine; ln += 1) {
    const lineObj = doc.line(ln)
    const info = parseTableRow(lineObj.text)
    parsed.push({ ln, from: lineObj.from, to: lineObj.to, raw: lineObj.text, info })
    if (info.alignable) {
      alignableRows += 1
      for (let c = 0; c < info.cells.length; c += 1) {
        colWidths[c] = Math.max(colWidths[c] ?? 0, info.cells[c].length)
      }
    }
  }

  if (alignableRows === 0) return false

  const changes: Array<{ from: number; to: number; insert: string }> = []
  for (const row of parsed) {
    if (!row.info.alignable) continue
    const paddedCells = row.info.cells.map((cell, idx) => {
      const isLast = idx === row.info.cells.length - 1
      // Keep last cell padded only when a row terminator (`\\`) or comment follows
      if (isLast && !row.info.rowEnd && !row.info.comment) return cell
      return cell.padEnd(colWidths[idx] ?? cell.length, ' ')
    })
    let formatted = `${row.info.indent}${paddedCells.join(' & ')}`
    if (row.info.rowEnd) formatted += ` ${row.info.rowEnd}`
    if (row.info.comment) formatted += ` ${row.info.comment}`
    formatted = formatted.trimEnd()
    if (formatted !== row.raw) {
      changes.push({ from: row.from, to: row.to, insert: formatted })
    }
  }

  if (changes.length > 0) {
    view.dispatch({ changes, scrollIntoView: true, userEvent: 'input.format' })
  }
  view.focus()
  return true
}

/**
 * Physical-key fallback for `Mod-/` on non-Latin keyboard layouts (e.g. Hebrew, Russian, Arabic, Greek)
 * where `e.key` is a non-ASCII character while `e.code === 'Slash'`.
 * Never triggers on ASCII keys like `-` (German QWERTZ zoom-out) so existing layouts stay safe.
 */
export const nonLatinCommentFallback: Extension = EditorView.domEventHandlers({
  keydown(event, view) {
    const isMac = isMacPlatform()
    const modPressed = isMac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey
    if (!modPressed || event.altKey || event.shiftKey) return false
    if (event.code !== 'Slash') return false
    if (!event.key || event.key === '/' || /^[\x00-\x7F]+$/.test(event.key)) return false
    event.preventDefault()
    toggleComment(view)
    return true
  }
})

/** Keybindings for smart LaTeX Enter, Shift-Enter, re-indent, wrap-env, and align-table. */
export const latexEditKeyBindings = [
  { key: 'Enter', run: smartLatexEnter },
  { key: 'Shift-Enter', run: plainIndentedNewline },
  { key: 'Mod-Alt-\\', run: reindentLatexSelection },
  { key: 'Mod-Alt-e', run: (view: EditorView) => wrapInEnvironment(view) },
  { key: 'Mod-Alt-t', run: (view: EditorView) => alignTableColumns(view) }
]

/** Keymap for smart LaTeX Enter, Shift-Enter, re-indent, wrap-env, and align-table. */
export const latexEditKeymap: Extension = Prec.default(keymap.of(latexEditKeyBindings))

/** Re-export core editing commands so controllers/menus use one consistent surface. */
export { indentLess, indentMore, toggleComment }

/** Returns the smart LaTeX editing extension bundle (without keymap, which setup.ts orders after completionKeymap). */
export function latexSmartEditBaseExtensions(initialSmartIndent = true): Extension[] {
  return [
    smartIndentCompartment.of(smartIndentEnabled.of(initialSmartIndent)),
    latexIndentService,
    autoDedentClosingEnvPlugin,
    nonLatinCommentFallback
  ]
}

/** Returns the complete smart LaTeX editing extension bundle (for standalone states and tests). */
export function latexSmartEditExtensions(initialSmartIndent = true): Extension[] {
  return [...latexSmartEditBaseExtensions(initialSmartIndent), latexEditKeymap]
}

/** Dynamically enables or disables live Smart Auto-Indent + Auto-`\item` without recreating `EditorState`. */
export function setSmartIndent(view: EditorView, enabled: boolean): void {
  view.dispatch({ effects: smartIndentCompartment.reconfigure(smartIndentEnabled.of(enabled)) })
}
