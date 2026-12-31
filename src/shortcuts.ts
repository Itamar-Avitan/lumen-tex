// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Itamar Avitan and Lumen TeX contributors.

/** Platform-aware keyboard shortcut registry, formatter, and DOM matcher for Lumen TeX. */

export type ShortcutGroup = 'Write' | 'Edit' | 'Review' | 'Build' | 'Collaborate' | 'Agents'

export type ShortcutId =
  | 'compile'
  | 'save'
  | 'toggle-pdf'
  | 'toggle-mode'
  | 'toggle-suggesting'
  | 'toggle-focus'
  | 'palette'
  | 'shortcuts-sheet'
  | 'sync-forward'
  | 'add-comment'
  | 'add-suggestion'
  | 'next-review-item'
  | 'prev-review-item'
  | 'next-issue'
  | 'prev-issue'
  | 'ask-agent'
  | 'toggle-assistant'
  | 'insert-inline-math'
  | 'insert-display-math'
  | 'insert-link'
  | 'bold'
  | 'italic'
  | 'underline'
  | 'emph'
  | 'find'
  | 'jump-to-definition'
  | 'toggle-comment'
  | 'indent-more'
  | 'indent-less'
  | 'reindent-selection'
  | 'wrap-environment'
  | 'align-table'
  | 'move-line-up'
  | 'move-line-down'
  | 'copy-line-up'
  | 'copy-line-down'
  | 'delete-line'
  | 'select-next-occurrence'
  | 'select-all-matches'
  | 'goto-line'
  | 'fold-code'
  | 'unfold-code'

export interface ShortcutDef {
  id: ShortcutId
  /** Canonical binding using CodeMirror-style tokens (`Mod`, `Alt`, `Shift`, `Enter`, etc.). */
  binding: string
  /** CodeMirror keymap string (lowercase letter when Shift is explicit). */
  cmKey: string
  group: ShortcutGroup
  title: string
  description?: string
  /** Whether the shortcut requires a .tex file (e.g. Visual mode or Suggesting mode). */
  texOnly?: boolean
  /** Whether the shortcut requires an active editor selection or buffer editability. */
  inEditor?: boolean
  /** True when owned by CodeMirror's built-in editor keymaps rather than a global Lumen TeX command. */
  builtin?: boolean
}

export const SHORTCUT_GROUPS: readonly ShortcutGroup[] = ['Write', 'Edit', 'Review', 'Build', 'Collaborate', 'Agents']

export const SHORTCUTS: readonly ShortcutDef[] = [
  // Write
  {
    id: 'toggle-mode',
    binding: 'Alt-Shift-V',
    cmKey: 'Alt-Shift-v',
    group: 'Write',
    title: 'Toggle Visual / Code mode',
    texOnly: true
  },
  {
    id: 'toggle-focus',
    binding: 'Alt-Shift-F',
    cmKey: 'Alt-Shift-f',
    group: 'Write',
    title: 'Toggle Focus mode'
  },
  {
    id: 'palette',
    binding: 'Mod-Shift-P',
    cmKey: 'Mod-Shift-p',
    group: 'Write',
    title: 'Open Command & Symbol Palette'
  },
  {
    id: 'shortcuts-sheet',
    binding: 'Mod-Shift-/',
    cmKey: 'Mod-Shift-/',
    group: 'Write',
    title: 'Keyboard Shortcuts Sheet'
  },
  {
    id: 'insert-inline-math',
    binding: 'Mod-Alt-4',
    cmKey: 'Mod-Alt-4',
    group: 'Write',
    title: 'Insert inline math ($...$)',
    inEditor: true
  },
  {
    id: 'insert-display-math',
    binding: 'Mod-Shift-M',
    cmKey: 'Mod-Shift-m',
    group: 'Write',
    title: 'Insert display math (\\[...\\])',
    inEditor: true
  },
  {
    id: 'bold',
    binding: 'Mod-B',
    cmKey: 'Mod-b',
    group: 'Write',
    title: 'Bold (\\textbf)',
    inEditor: true
  },
  {
    id: 'italic',
    binding: 'Mod-I',
    cmKey: 'Mod-i',
    group: 'Write',
    title: 'Italic (\\textit)',
    inEditor: true
  },
  {
    id: 'underline',
    binding: 'Mod-U',
    cmKey: 'Mod-u',
    group: 'Write',
    title: 'Underline (\\underline)',
    inEditor: true
  },
  {
    id: 'emph',
    binding: 'Mod-E',
    cmKey: 'Mod-e',
    group: 'Write',
    title: 'Emphasis (\\emph)',
    inEditor: true
  },
  {
    id: 'insert-link',
    binding: 'Mod-K',
    cmKey: 'Mod-k',
    group: 'Write',
    title: 'Insert link (\\href)',
    inEditor: true
  },
  {
    id: 'find',
    binding: 'Mod-F',
    cmKey: 'Mod-f',
    group: 'Write',
    title: 'Find and replace',
    inEditor: true
  },
  {
    id: 'jump-to-definition',
    binding: 'F12',
    cmKey: 'F12',
    group: 'Write',
    title: 'Jump to definition (or Mod+Click)',
    inEditor: true
  },

  // Edit (CodeMirror built-in + LaTeX editing & indentation)
  {
    id: 'toggle-comment',
    binding: 'Mod-/',
    cmKey: 'Mod-/',
    group: 'Edit',
    title: 'Toggle line comment (%)',
    inEditor: true,
    builtin: true
  },
  {
    id: 'indent-more',
    binding: 'Mod-]',
    cmKey: 'Mod-]',
    group: 'Edit',
    title: 'Indent lines (or Tab)',
    inEditor: true,
    builtin: true
  },
  {
    id: 'indent-less',
    binding: 'Mod-[',
    cmKey: 'Mod-[',
    group: 'Edit',
    title: 'Outdent lines (or Shift+Tab)',
    inEditor: true,
    builtin: true
  },
  {
    id: 'reindent-selection',
    binding: 'Mod-Alt-\\',
    cmKey: 'Mod-Alt-\\',
    group: 'Edit',
    title: 'Re-indent selection / environment',
    inEditor: true
  },
  {
    id: 'wrap-environment',
    binding: 'Mod-Alt-E',
    cmKey: 'Mod-Alt-e',
    group: 'Edit',
    title: 'Wrap in \\begin{...}...\\end{...}',
    texOnly: true,
    inEditor: true
  },
  {
    id: 'align-table',
    binding: 'Mod-Alt-T',
    cmKey: 'Mod-Alt-t',
    group: 'Edit',
    title: 'Align table & columns',
    texOnly: true,
    inEditor: true
  },
  {
    id: 'move-line-up',
    binding: 'Alt-ArrowUp',
    cmKey: 'Alt-ArrowUp',
    group: 'Edit',
    title: 'Move line(s) up',
    inEditor: true,
    builtin: true
  },
  {
    id: 'move-line-down',
    binding: 'Alt-ArrowDown',
    cmKey: 'Alt-ArrowDown',
    group: 'Edit',
    title: 'Move line(s) down',
    inEditor: true,
    builtin: true
  },
  {
    id: 'copy-line-up',
    binding: 'Shift-Alt-ArrowUp',
    cmKey: 'Shift-Alt-ArrowUp',
    group: 'Edit',
    title: 'Duplicate line(s) up',
    inEditor: true,
    builtin: true
  },
  {
    id: 'copy-line-down',
    binding: 'Shift-Alt-ArrowDown',
    cmKey: 'Shift-Alt-ArrowDown',
    group: 'Edit',
    title: 'Duplicate line(s) down',
    inEditor: true,
    builtin: true
  },
  {
    id: 'delete-line',
    binding: 'Mod-Shift-K',
    cmKey: 'Mod-Shift-k',
    group: 'Edit',
    title: 'Delete line',
    inEditor: true,
    builtin: true
  },
  {
    id: 'select-next-occurrence',
    binding: 'Mod-D',
    cmKey: 'Mod-d',
    group: 'Edit',
    title: 'Select next match (multi-cursor)',
    inEditor: true,
    builtin: true
  },
  {
    id: 'select-all-matches',
    binding: 'Mod-Shift-L',
    cmKey: 'Mod-Shift-l',
    group: 'Edit',
    title: 'Select all matches',
    inEditor: true,
    builtin: true
  },
  {
    id: 'goto-line',
    binding: 'Mod-Alt-G',
    cmKey: 'Mod-Alt-g',
    group: 'Edit',
    title: 'Go to line',
    inEditor: true,
    builtin: true
  },
  {
    id: 'fold-code',
    binding: 'Mod-Alt-[',
    cmKey: 'Mod-Alt-[',
    group: 'Edit',
    title: 'Fold block',
    inEditor: true,
    builtin: true
  },
  {
    id: 'unfold-code',
    binding: 'Mod-Alt-]',
    cmKey: 'Mod-Alt-]',
    group: 'Edit',
    title: 'Unfold block',
    inEditor: true,
    builtin: true
  },

  // Review
  {
    id: 'toggle-suggesting',
    binding: 'Alt-Shift-S',
    cmKey: 'Alt-Shift-s',
    group: 'Review',
    title: 'Toggle Suggesting (Track Changes) mode',
    texOnly: true
  },
  {
    id: 'add-comment',
    binding: 'Mod-Shift-C',
    cmKey: 'Mod-Shift-c',
    group: 'Review',
    title: 'Add review comment',
    inEditor: true
  },
  {
    id: 'add-suggestion',
    binding: 'Mod-Shift-E',
    cmKey: 'Mod-Shift-e',
    group: 'Review',
    title: 'Add suggested edit',
    inEditor: true
  },
  {
    id: 'next-review-item',
    binding: 'Alt-F8',
    cmKey: 'Alt-F8',
    group: 'Review',
    title: 'Next review item'
  },
  {
    id: 'prev-review-item',
    binding: 'Shift-Alt-F8',
    cmKey: 'Shift-Alt-F8',
    group: 'Review',
    title: 'Previous review item'
  },

  // Build
  {
    id: 'compile',
    binding: 'Mod-Enter',
    cmKey: 'Mod-Enter',
    group: 'Build',
    title: 'Compile PDF'
  },
  {
    id: 'save',
    binding: 'Mod-S',
    cmKey: 'Mod-s',
    group: 'Build',
    title: 'Save file'
  },
  {
    id: 'toggle-pdf',
    binding: 'Mod-\\',
    cmKey: 'Mod-\\',
    group: 'Build',
    title: 'Toggle PDF preview'
  },
  {
    id: 'sync-forward',
    binding: 'Mod-Shift-J',
    cmKey: 'Mod-Shift-j',
    group: 'Build',
    title: 'SyncTeX forward to PDF'
  },
  {
    id: 'next-issue',
    binding: 'F8',
    cmKey: 'F8',
    group: 'Build',
    title: 'Next error or warning'
  },
  {
    id: 'prev-issue',
    binding: 'Shift-F8',
    cmKey: 'Shift-F8',
    group: 'Build',
    title: 'Previous error or warning'
  },

  // Agents
  {
    id: 'ask-agent',
    binding: 'Mod-Shift-A',
    cmKey: 'Mod-Shift-a',
    group: 'Agents',
    title: 'Ask an Agent'
  },
  {
    id: 'toggle-assistant',
    binding: 'Alt-Shift-L',
    cmKey: 'Alt-Shift-l',
    group: 'Agents',
    title: 'Toggle Assistant panel'
  }
]

const BY_ID = new Map<ShortcutId, ShortcutDef>(SHORTCUTS.map((s) => [s.id, s]))

/** Returns the shortcut definition for `id`. */
export function getShortcut(id: ShortcutId): ShortcutDef {
  const found = BY_ID.get(id)
  if (!found) throw new Error(`Unknown shortcut id: ${id}`)
  return found
}

/** Detects whether the current UI runs on macOS / iPadOS (Apple platform modifier conventions). */
export function isMacPlatform(): boolean {
  if (typeof navigator !== 'undefined') {
    const nav = navigator as Navigator & { userAgentData?: { platform?: string } }
    const plat = nav.userAgentData?.platform || nav.platform || nav.userAgent || ''
    if (/mac|iphone|ipad|ipod|darwin/i.test(plat)) return true
    if (plat) return false
  }
  if (typeof process !== 'undefined' && typeof process.platform === 'string') {
    return process.platform === 'darwin'
  }
  return false
}

function resolveIsMac(platform?: boolean | string): boolean {
  if (typeof platform === 'boolean') return platform
  if (typeof platform === 'string') return /mac|darwin/i.test(platform)
  return isMacPlatform()
}

interface ParsedBinding {
  mod: boolean
  ctrl: boolean
  meta: boolean
  alt: boolean
  shift: boolean
  key: string
}

function parseBinding(binding: string): ParsedBinding {
  const parts = binding.split('-').filter((p, idx, arr) => p.length > 0 || idx === arr.length - 1)
  // Handle trailing `-` if binding ended in `-`
  const rawParts = binding.endsWith('--') ? [...binding.slice(0, -1).split('-'), '-'] : binding.split('-')
  const tokens = rawParts.length > 0 ? rawParts : parts
  const key = tokens[tokens.length - 1] ?? ''
  let mod = false
  let ctrl = false
  let meta = false
  let alt = false
  let shift = false
  for (let i = 0; i < tokens.length - 1; i++) {
    const modTok = tokens[i].toLowerCase()
    if (modTok === 'mod') mod = true
    else if (modTok === 'ctrl' || modTok === 'control') ctrl = true
    else if (modTok === 'meta' || modTok === 'cmd' || modTok === 'super') meta = true
    else if (modTok === 'alt' || modTok === 'option') alt = true
    else if (modTok === 'shift') shift = true
  }
  return { mod, ctrl, meta, alt, shift, key }
}

const CODE_FOR_KEY: Record<string, readonly string[]> = {
  '\\': ['Backslash'],
  '/': ['Slash'],
  enter: ['Enter', 'NumpadEnter'],
  escape: ['Escape'],
  esc: ['Escape'],
  arrowup: ['ArrowUp'],
  arrowdown: ['ArrowDown'],
  arrowleft: ['ArrowLeft'],
  arrowright: ['ArrowRight'],
  '=': ['Equal', 'NumpadEqual'],
  '-': ['Minus', 'NumpadSubtract'],
  '+': ['Equal', 'NumpadAdd'],
  '[': ['BracketLeft'],
  ']': ['BracketRight'],
  ';': ['Semicolon'],
  ',': ['Comma'],
  '.': ['Period'],
  ' ': ['Space'],
  space: ['Space']
}

function expectedCodesForKey(key: string): readonly string[] {
  if (/^[a-z]$/i.test(key)) return [`Key${key.toUpperCase()}`]
  if (/^[0-9]$/.test(key)) return [`Digit${key}`]
  if (/^F(?:[1-9]|1[0-2])$/i.test(key)) return [key.toUpperCase()]
  const mapped = CODE_FOR_KEY[key.toLowerCase()]
  if (mapped) return mapped
  return [key]
}

const MAC_KEY_LABEL: Record<string, string> = {
  enter: '↵',
  arrowup: '↑',
  arrowdown: '↓',
  arrowleft: '←',
  arrowright: '→',
  escape: 'Esc',
  backspace: '⌫',
  delete: '⌦',
  space: 'Space'
}

const PC_KEY_LABEL: Record<string, string> = {
  enter: 'Enter',
  arrowup: 'Up',
  arrowdown: 'Down',
  arrowleft: 'Left',
  arrowright: 'Right',
  escape: 'Esc',
  space: 'Space'
}

/**
 * Formats a canonical shortcut binding (e.g. `'Mod-Shift-P'`, `'Alt-Shift-V'`)
 * for display on macOS (`⇧⌘P`, `⌥⇧V`) or Windows/Linux (`Ctrl+Shift+P`, `Alt+Shift+V`).
 */
export function formatKeys(binding: string, platform?: boolean | string): string {
  if (!binding) return ''
  const isMac = resolveIsMac(platform)
  const parsed = parseBinding(binding)
  const wantCtrl = parsed.ctrl || (!isMac && parsed.mod)
  const wantMeta = parsed.meta || (isMac && parsed.mod)

  const rawKey = parsed.key
  const keyLower = rawKey.toLowerCase()
  const keyLabel = isMac
    ? MAC_KEY_LABEL[keyLower] ?? (/^[a-z]$/i.test(rawKey) ? rawKey.toUpperCase() : rawKey)
    : PC_KEY_LABEL[keyLower] ?? (/^[a-z]$/i.test(rawKey) ? rawKey.toUpperCase() : rawKey)

  if (isMac) {
    const mods: string[] = []
    if (wantCtrl) mods.push('⌃')
    if (parsed.alt) mods.push('⌥')
    if (parsed.shift) mods.push('⇧')
    if (wantMeta) mods.push('⌘')
    return `${mods.join('')}${keyLabel}`
  }

  const parts: string[] = []
  if (wantCtrl) parts.push('Ctrl')
  if (parsed.alt) parts.push('Alt')
  if (parsed.shift) parts.push('Shift')
  if (wantMeta) parts.push('Meta')
  parts.push(keyLabel)
  return parts.join('+')
}

/** Formats the shortcut for `id` on the current or specified platform. */
export function formatShortcut(id: ShortcutId, platform?: boolean | string): string {
  return formatKeys(getShortcut(id).binding, platform)
}

/**
 * Matches a KeyboardEvent against a ShortcutDef or canonical binding string.
 * Uses `e.code` when `alt` is held (so macOS Option / Option+Shift characters match physical keys reliably),
 * uses `e.key` otherwise (supporting layout-aware shifted characters like `'?'` for `'/'` and `'+'` for `'='`),
 * and enforces strict OS modifier (`metaKey` on Mac, `ctrlKey` elsewhere).
 */
export function matchesShortcut(
  e: Pick<KeyboardEvent, 'code' | 'key' | 'ctrlKey' | 'metaKey' | 'altKey' | 'shiftKey'>,
  target: ShortcutDef | string,
  platform?: boolean | string
): boolean {
  const binding = typeof target === 'string' ? (BY_ID.get(target as ShortcutId)?.binding ?? target) : target.binding
  if (!binding) return false
  const isMac = resolveIsMac(platform)
  const parsed = parseBinding(binding)
  const wantCtrl = parsed.ctrl || (!isMac && parsed.mod)
  const wantMeta = parsed.meta || (isMac && parsed.mod)

  if (Boolean(e.ctrlKey) !== wantCtrl) return false
  if (Boolean(e.metaKey) !== wantMeta) return false
  if (Boolean(e.altKey) !== parsed.alt) return false
  if (Boolean(e.shiftKey) !== parsed.shift) return false

  if (parsed.alt) {
    if (e.code) {
      return expectedCodesForKey(parsed.key).includes(e.code)
    }
    return (e.key ?? '').toLowerCase() === parsed.key.toLowerCase()
  }

  const rawEventKey = e.key ?? ''
  if (rawEventKey) {
    const eventKey = rawEventKey.toLowerCase()
    const targetKey = parsed.key.toLowerCase()
    if (eventKey === targetKey) return true
    if (parsed.shift) {
      if (targetKey === '/' && rawEventKey === '?') return true
      if (targetKey === '=' && rawEventKey === '+') return true
    }
    return false
  }
  if (e.code) {
    return expectedCodesForKey(parsed.key).includes(e.code)
  }
  return false
}

/**
 * Returns true if `target` is an interactive text/form control (`input`, `textarea`,
 * `select`, or `[contenteditable]`) outside the CodeMirror `.cm-editor` surface, so global
 * window shortcut handlers do not hijack typing or submit shortcuts inside inputs/modals.
 */
export function isEditableEventTarget(target: EventTarget | null): boolean {
  if (!target || typeof target !== 'object') return false
  const el = target as HTMLElement
  if (typeof el.closest === 'function' && el.closest('.cm-editor')) return false
  const tag = typeof el.tagName === 'string' ? el.tagName.toUpperCase() : ''
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true
  if (el.isContentEditable) return true
  if (typeof el.getAttribute === 'function') {
    const ce = el.getAttribute('contenteditable')
    if (ce !== null && ce !== 'false') return true
  }
  return false
}
