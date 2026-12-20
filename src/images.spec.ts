import assert from 'node:assert/strict'
import { test } from 'node:test'
import { ImageStore } from './images'
import { stripUndefinedDeep } from './protocol'

function assertNoUndefinedValues(value: unknown, path = '$'): void {
  if (Array.isArray(value)) {
    value.forEach((item, idx) => assertNoUndefinedValues(item, `${path}[${idx}]`))
    return
  }
  if (value !== null && typeof value === 'object') {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      assert.notEqual(v, undefined, `RPC payload must not contain undefined at ${path}.${k}`)
      assertNoUndefinedValues(v, `${path}.${k}`)
    }
  }
}

test('stripUndefinedDeep omits undefined own keys recursively while preserving falsy JSON values', () => {
  const cleaned = stripUndefinedDeep({
    sessionId: undefined,
    projectDir: '/paper',
    count: 0,
    empty: '',
    flag: false,
    nil: null,
    nested: {
      keep: 'yes',
      drop: undefined,
      items: [{ a: 1, b: undefined }]
    }
  })

  assertNoUndefinedValues(cleaned)
  assert.equal('sessionId' in cleaned, false)
  assert.equal(cleaned.projectDir, '/paper')
  assert.equal(cleaned.count, 0)
  assert.equal(cleaned.empty, '')
  assert.equal(cleaned.flag, false)
  assert.equal(cleaned.nil, null)
  assert.equal('drop' in cleaned.nested, false)
  assert.equal('b' in cleaned.nested.items[0], false)
  assert.equal(cleaned.nested.items[0].a, 1)
})

test('ImageStore defers tex.locate while attach is in flight and never sends undefined RPC fields', async () => {
  const prevOrca = (globalThis as { orca?: unknown }).orca
  const prevCreateObjectUrl = URL.createObjectURL
  const prevRevokeObjectUrl = URL.revokeObjectURL
  const calls: Array<{ method: string; input: Record<string, unknown> }> = []

  ;(globalThis as { orca?: unknown }).orca = {
    plugin: {
      request: async (method: string, input: Record<string, unknown>) => {
        assertNoUndefinedValues(input, method)
        calls.push({ method, input })
        if (method === 'image.read') {
          return {
            found: true,
            path: 'figures/fig1.pdf',
            mime: 'application/pdf',
            size: 120,
            mtimeMs: 1000,
            data: '',
            next: null
          }
        }
        if (method === 'tex.locate') {
          return { location: null }
        }
        return {}
      }
    }
  }
  URL.createObjectURL = () => 'blob:mock'
  URL.revokeObjectURL = () => {}

  try {
    let activeSession: string | undefined
    const store = new ImageStore(
      () => '\\includegraphics{figures/fig1.pdf}\n',
      () => activeSession
    )
    let changeCount = 0
    store.onChange = () => {
      changeCount += 1
    }

    // Begin attach before Visual mode requests an image: no tex.locate RPC should fire yet
    store.beginAttach()
    const preAttachLoad = store.load('figures/fig1.pdf')
    await new Promise((r) => setTimeout(r, 15))
    assert.equal(calls.length, 0, 'must not fire tex.locate or image.read while attach is in flight')

    // Complete attach with sessionId + location
    activeSession = 'sess-remote-1'
    store.setSessionId(activeSession)
    store.setLocation('', 'main.tex')
    store.finishAttach()

    await preAttachLoad
    assert.ok(changeCount >= 1, 'setLocation should bump generation to re-request images with sessionId')

    // Post-attach load uses image.read directly with sessionId and ZERO tex.locate calls
    const loaded = await store.load('figures/fig1.pdf')
    assert.equal(loaded?.path, 'figures/fig1.pdf')
    assert.equal(loaded?.mime, 'application/pdf')
    assert.equal(
      calls.some((c) => c.method === 'tex.locate'),
      false,
      'must not call tex.locate once attach supplied sessionId and location'
    )
    const readCall = calls.find((c) => c.method === 'image.read')
    assert.ok(readCall)
    assert.equal(readCall.input.sessionId, 'sess-remote-1')
    store.destroy()

    // Unattached fallback: large text > 32 KiB omits `text` rather than sending `text: undefined`,
    // and when tex.locate returns null with no sessionId, image.read is NOT called.
    calls.length = 0
    const largeDoc = '%'.repeat(40_000)
    const unattachedStore = new ImageStore(() => largeDoc, () => undefined)
    unattachedStore.beginAttach()
    const pending = unattachedStore.load('figures/missing.png')
    unattachedStore.finishAttach()
    const res = await pending
    assert.equal(res, null)
    const locateCall = calls.find((c) => c.method === 'tex.locate')
    assert.ok(locateCall)
    assert.equal('text' in locateCall.input, false, 'large text must be omitted instead of undefined')
    assert.equal(
      calls.some((c) => c.method === 'image.read'),
      false,
      'must not call image.read when neither sessionId nor disk location exists'
    )
    unattachedStore.destroy()
  } finally {
    ;(globalThis as { orca?: unknown }).orca = prevOrca
    URL.createObjectURL = prevCreateObjectUrl
    URL.revokeObjectURL = prevRevokeObjectUrl
  }
})
