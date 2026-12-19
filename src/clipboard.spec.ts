import assert from 'node:assert/strict'
import { test } from 'node:test'
import { canReadClipboardText, copyTextToClipboard, isOrcaIsolatedFrame } from './clipboard'

test('copyTextToClipboard prefers execCommand copy in DOM and falls back to navigator.clipboard', async () => {
  const g = globalThis as Record<string, unknown>
  const prevDocDesc = Object.getOwnPropertyDescriptor(g, 'document')
  const prevNavDesc = Object.getOwnPropertyDescriptor(g, 'navigator')
  const prevLocDesc = Object.getOwnPropertyDescriptor(g, 'location')
  const setGlobal = (key: string, value: unknown) => {
    Object.defineProperty(g, key, { value, configurable: true, writable: true })
  }
  const restoreGlobal = (key: string, desc: PropertyDescriptor | undefined) => {
    if (desc) Object.defineProperty(g, key, desc)
    else delete g[key]
  }

  try {
    // 1. Simulated isolated frame (`orca-plugin-frame:`): canReadClipboardText is false, execCommand('copy') succeeds
    let copiedViaExec = ''
    let removed = false
    const fakeTa = {
      value: '',
      style: {} as Record<string, string>,
      setAttribute() {},
      focus() {},
      select() {},
      setSelectionRange() {},
      remove() {
        removed = true
      }
    }
    setGlobal('location', { protocol: 'orca-plugin-frame:' })
    setGlobal('navigator', {
      clipboard: {
        readText: async () => {
          throw new Error('denied')
        },
        writeText: async () => {
          throw new Error('denied')
        }
      }
    })
    setGlobal('document', {
      activeElement: null,
      body: {
        append() {}
      },
      createElement: () => fakeTa,
      execCommand: (cmd: string) => {
        if (cmd === 'copy') {
          copiedViaExec = fakeTa.value
          return true
        }
        return false
      }
    })

    assert.equal(isOrcaIsolatedFrame(), true)
    assert.equal(canReadClipboardText(), false)
    assert.equal(await copyTextToClipboard('git push origin main'), true)
    assert.equal(copiedViaExec, 'git push origin main')
    assert.equal(removed, true)

    // 2. Fallback to navigator.clipboard when execCommand returns false
    let copiedViaNav = ''
    setGlobal('location', { protocol: 'https:' })
    setGlobal('document', {
      activeElement: null,
      body: { append() {} },
      createElement: () => fakeTa,
      execCommand: () => false
    })
    setGlobal('navigator', {
      clipboard: {
        readText: async () => 'x',
        writeText: async (t: string) => {
          copiedViaNav = t
        }
      }
    })
    assert.equal(isOrcaIsolatedFrame(), false)
    assert.equal(canReadClipboardText(), true)
    assert.equal(await copyTextToClipboard('hello'), true)
    assert.equal(copiedViaNav, 'hello')

    // 3. Returns false cleanly when both fail
    setGlobal('navigator', {
      clipboard: {
        writeText: async () => {
          throw new Error('denied')
        }
      }
    })
    assert.equal(await copyTextToClipboard('nope'), false)
  } finally {
    restoreGlobal('document', prevDocDesc)
    restoreGlobal('navigator', prevNavDesc)
    restoreGlobal('location', prevLocDesc)
  }
})
