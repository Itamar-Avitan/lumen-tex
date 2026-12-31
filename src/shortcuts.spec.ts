import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  formatKeys,
  formatShortcut,
  getShortcut,
  isEditableEventTarget,
  matchesShortcut,
  SHORTCUTS
} from './shortcuts'

test('formatShortcut & formatKeys format platform-native labels without hardcoding Mac glyphs on Windows/Linux', () => {
  assert.equal(formatShortcut('toggle-mode', 'MacIntel'), '⌥⇧V')
  assert.equal(formatShortcut('toggle-mode', 'Win32'), 'Alt+Shift+V')
  assert.equal(formatShortcut('palette', 'MacIntel'), '⇧⌘P')
  assert.equal(formatShortcut('palette', 'Linux x86_64'), 'Ctrl+Shift+P')
  assert.equal(formatKeys('Mod-Enter', 'Linux x86_64'), 'Ctrl+Enter')
  assert.equal(formatKeys('Mod-Enter', 'MacIntel'), '⌘↵')
})

test('matchesShortcut matches via e.code for macOS Option+Shift dead/special characters and enforces strict OS mod', () => {
  // macOS Alt+Shift+V emits e.key === '◊' with e.code === 'KeyV'
  assert.equal(
    matchesShortcut(
      { code: 'KeyV', key: '◊', altKey: true, shiftKey: true, ctrlKey: false, metaKey: false },
      getShortcut('toggle-mode'),
      'MacIntel'
    ),
    true
  )
  // macOS Alt+Shift+S emits 'Í' with KeyS
  assert.equal(
    matchesShortcut(
      { code: 'KeyS', key: 'Í', altKey: true, shiftKey: true, ctrlKey: false, metaKey: false },
      getShortcut('toggle-suggesting'),
      'MacIntel'
    ),
    true
  )
  // macOS Alt+Shift+F emits 'Ï' with KeyF
  assert.equal(
    matchesShortcut(
      { code: 'KeyF', key: 'Ï', altKey: true, shiftKey: true, ctrlKey: false, metaKey: false },
      getShortcut('toggle-focus'),
      'MacIntel'
    ),
    true
  )

  // Strict OS modifier: Ctrl+P on Mac must NOT match Mod-Shift-P (Meta)
  assert.equal(
    matchesShortcut(
      { code: 'KeyP', key: 'P', altKey: false, shiftKey: true, ctrlKey: true, metaKey: false },
      getShortcut('palette'),
      'MacIntel'
    ),
    false
  )
  // Meta+P on Linux/Win must NOT match Mod-Shift-P (Ctrl)
  assert.equal(
    matchesShortcut(
      { code: 'KeyP', key: 'P', altKey: false, shiftKey: true, ctrlKey: false, metaKey: true },
      getShortcut('palette'),
      'Win32'
    ),
    false
  )
})

test('custom shortcuts do not hijack CM6 built-in keys and built-in edit shortcuts are registered', () => {
  const customBindings = new Set(SHORTCUTS.filter((s) => !s.builtin).map((s) => s.cmKey.toLowerCase()))
  assert.equal(customBindings.has('mod-shift-k'), false)
  assert.equal(customBindings.has('mod-/'), false)
  assert.equal(customBindings.has('mod-alt-arrowup'), false)
  assert.equal(customBindings.has('mod-alt-arrowdown'), false)
  assert.equal(customBindings.has('mod-m'), false)
  assert.equal(customBindings.has('mod-shift-4'), false)

  assert.equal(getShortcut('toggle-comment').binding, 'Mod-/')
  assert.equal(getShortcut('toggle-comment').builtin, true)
  assert.equal(getShortcut('delete-line').binding, 'Mod-Shift-K')
  assert.equal(getShortcut('delete-line').builtin, true)
  assert.equal(getShortcut('indent-more').binding, 'Mod-]')
  assert.equal(getShortcut('indent-less').binding, 'Mod-[')
  assert.equal(getShortcut('reindent-selection').binding, 'Mod-Alt-\\')
  assert.equal(getShortcut('wrap-environment').binding, 'Mod-Alt-E')
  assert.equal(getShortcut('align-table').binding, 'Mod-Alt-T')
})

test('isEditableEventTarget distinguishes external form inputs from CodeMirror editor content', () => {
  const inputEl = { tagName: 'INPUT', closest: () => null, getAttribute: () => null }
  const textareaEl = { tagName: 'TEXTAREA', closest: () => null, getAttribute: () => null }
  const ceEl = { tagName: 'DIV', isContentEditable: true, closest: () => null, getAttribute: () => 'true' }
  const cmContent = { tagName: 'DIV', isContentEditable: true, closest: (sel: string) => (sel === '.cm-editor' ? {} : null) }

  assert.equal(isEditableEventTarget(inputEl as unknown as EventTarget), true)
  assert.equal(isEditableEventTarget(textareaEl as unknown as EventTarget), true)
  assert.equal(isEditableEventTarget(ceEl as unknown as EventTarget), true)
  assert.equal(isEditableEventTarget(cmContent as unknown as EventTarget), false)
})

test('F8 / Shift-F8 are bound to diagnostics (next-issue / prev-issue) and Alt-F8 / Shift-Alt-F8 to review navigation without key conflicts', () => {
  const cmKeys = new Set<string>()
  const bindings = new Set<string>()
  for (const s of SHORTCUTS) {
    const ck = s.cmKey.toLowerCase()
    const bk = s.binding.toLowerCase()
    assert.equal(cmKeys.has(ck), false, `duplicate cmKey ${s.cmKey}`)
    assert.equal(bindings.has(bk), false, `duplicate binding ${s.binding}`)
    cmKeys.add(ck)
    bindings.add(bk)
  }

  for (const forbidden of ['mod-shift-4']) {
    assert.equal(cmKeys.has(forbidden), false, `cmKey ${forbidden} must not exist`)
    assert.equal(bindings.has(forbidden), false, `binding ${forbidden} must not exist`)
  }

  assert.equal(getShortcut('shortcuts-sheet').binding, 'Mod-Shift-/')
  assert.equal(getShortcut('shortcuts-sheet').cmKey, 'Mod-Shift-/')
  assert.equal(getShortcut('insert-inline-math').binding, 'Mod-Alt-4')
  assert.equal(getShortcut('insert-inline-math').cmKey, 'Mod-Alt-4')
  assert.equal(getShortcut('next-issue').binding, 'F8')
  assert.equal(getShortcut('next-issue').cmKey, 'F8')
  assert.equal(getShortcut('prev-issue').binding, 'Shift-F8')
  assert.equal(getShortcut('prev-issue').cmKey, 'Shift-F8')
  assert.equal(getShortcut('next-review-item').binding, 'Alt-F8')
  assert.equal(getShortcut('next-review-item').cmKey, 'Alt-F8')
  assert.equal(getShortcut('prev-review-item').binding, 'Shift-Alt-F8')
  assert.equal(getShortcut('prev-review-item').cmKey, 'Shift-Alt-F8')
})

test('matchesShortcut uses e.key when !altKey (AZERTY/Dvorak layout support) and e.code when altKey is true', () => {
  // Non-QWERTY (e.g. AZERTY/Dvorak) Mod-Shift-/ emits key '?' with a non-Slash physical code
  for (const [plat, modFlags] of [
    ['MacIntel', { ctrlKey: false, metaKey: true }],
    ['Linux x86_64', { ctrlKey: true, metaKey: false }]
  ] as const) {
    assert.equal(
      matchesShortcut(
        { code: 'KeyL', key: '?', altKey: false, shiftKey: true, ...modFlags },
        getShortcut('shortcuts-sheet'),
        plat
      ),
      true
    )
    assert.equal(
      matchesShortcut(
        { code: 'Slash', key: '/', altKey: false, shiftKey: true, ...modFlags },
        getShortcut('shortcuts-sheet'),
        plat
      ),
      true
    )
    // Wrong e.key must NOT match when !altKey even if e.code is Slash
    assert.equal(
      matchesShortcut(
        { code: 'Slash', key: 'x', altKey: false, shiftKey: true, ...modFlags },
        getShortcut('shortcuts-sheet'),
        plat
      ),
      false
    )
    // Mod-Shift-= zoom-in emits key '+' on non-QWERTY/US layouts
    assert.equal(
      matchesShortcut(
        { code: 'BracketRight', key: '+', altKey: false, shiftKey: true, ...modFlags },
        'Mod-Shift-=',
        plat
      ),
      true
    )
  }

  // When altKey is true (Mod-Alt-4), matches via e.code even if Option+4 emits a dead/special char
  assert.equal(
    matchesShortcut(
      { code: 'Digit4', key: '¢', altKey: true, shiftKey: false, ctrlKey: false, metaKey: true },
      getShortcut('insert-inline-math'),
      'MacIntel'
    ),
    true
  )
  // Wrong e.code with altKey=true must NOT match even if e.key === '4'
  assert.equal(
    matchesShortcut(
      { code: 'Digit5', key: '4', altKey: true, shiftKey: false, ctrlKey: false, metaKey: true },
      getShortcut('insert-inline-math'),
      'MacIntel'
    ),
    false
  )

  // F8 / Shift-F8 diagnostics and Alt-F8 / Shift-Alt-F8 review navigation
  assert.equal(
    matchesShortcut(
      { code: 'F8', key: 'F8', altKey: false, shiftKey: false, ctrlKey: false, metaKey: false },
      getShortcut('next-issue'),
      'Linux x86_64'
    ),
    true
  )
  assert.equal(
    matchesShortcut(
      { code: 'F8', key: 'F8', altKey: false, shiftKey: true, ctrlKey: false, metaKey: false },
      getShortcut('prev-issue'),
      'Linux x86_64'
    ),
    true
  )
  assert.equal(
    matchesShortcut(
      { code: 'F8', key: 'F8', altKey: true, shiftKey: false, ctrlKey: false, metaKey: false },
      getShortcut('next-review-item'),
      'Linux x86_64'
    ),
    true
  )
  assert.equal(
    matchesShortcut(
      { code: 'F8', key: 'F8', altKey: true, shiftKey: true, ctrlKey: false, metaKey: false },
      getShortcut('prev-review-item'),
      'Linux x86_64'
    ),
    true
  )
  assert.equal(
    matchesShortcut(
      { code: 'F8', key: 'F8', altKey: false, shiftKey: false, ctrlKey: false, metaKey: false },
      getShortcut('next-review-item'),
      'Linux x86_64'
    ),
    false
  )
})
