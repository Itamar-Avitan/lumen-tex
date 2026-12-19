import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mockHost, mountWorker } from 'orca/testing'
import type { CitationEntry } from '../../src/protocol'
import {
  buildNormalizedBibKey,
  findDuplicateCitation,
  parseIdentifier,
  registerBibHandlers,
  resolveAndAddBib,
  resolveBibIdentifier,
  searchCrossrefBibliography
} from './resolve'
import {
  DEFAULT_ZOTERO_ENDPOINT,
  normalizeZoteroEndpoint,
  resolveLocalZoteroUrl,
  zoteroPick,
  zoteroSyncCollection
} from './zotero'

test('parseIdentifier recognizes DOI, arXiv, and OpenReview identifiers', () => {
  assert.deepEqual(parseIdentifier('10.1038/s41593-024-01234-5'), {
    kind: 'doi',
    doi: '10.1038/s41593-024-01234-5'
  })
  assert.deepEqual(parseIdentifier('https://doi.org/10.1145/123456.7890.'), {
    kind: 'doi',
    doi: '10.1145/123456.7890'
  })
  assert.deepEqual(parseIdentifier('2406.01234v2'), {
    kind: 'arxiv',
    arxivId: '2406.01234v2'
  })
  assert.deepEqual(parseIdentifier('https://arxiv.org/pdf/2406.01234.pdf'), {
    kind: 'arxiv',
    arxivId: '2406.01234'
  })
  assert.deepEqual(parseIdentifier('https://openreview.net/forum?id=abc123XYZ_'), {
    kind: 'openreview',
    noteId: 'abc123XYZ_'
  })
  assert.equal(parseIdentifier('just some random text'), null)
})

test('buildNormalizedBibKey generates author+year+firstword and disambiguates collisions', () => {
  const key1 = buildNormalizedBibKey({
    author: 'J{\'e}r{\^o}me Smith and Jane Doe',
    year: '2024',
    title: 'A Spiking Neural Network for Brain Recovery'
  })
  assert.equal(key1, 'smith2024spiking')

  const key2 = buildNormalizedBibKey(
    { author: 'Smith, John', year: '2024', title: 'Spiking Models' },
    new Set(['smith2024spiking'])
  )
  assert.equal(key2, 'smith2024spikingb')
})

test('findDuplicateCitation detects duplicates by DOI, arXiv ID, and normalized title', () => {
  const existing: CitationEntry[] = [
    {
      key: 'smith2024spiking',
      type: 'article',
      title: '{Spiking Neural Networks for Brain Recovery}',
      author: 'John Smith',
      year: '2024',
      venue: 'Nature Neuroscience',
      doi: '10.1038/s41593-024-01234-5',
      arxiv: '2406.01234v1'
    }
  ]

  assert.equal(
    findDuplicateCitation({ doi: 'https://doi.org/10.1038/S41593-024-01234-5', title: 'Other' }, existing)?.key,
    'smith2024spiking'
  )
  assert.equal(
    findDuplicateCitation({ arxiv: '2406.01234v2', title: 'Other' }, existing)?.key,
    'smith2024spiking'
  )
  assert.equal(
    findDuplicateCitation({ title: 'Spiking Neural Networks for Brain Recovery!' }, existing)?.key,
    'smith2024spiking'
  )
  assert.equal(
    findDuplicateCitation({ title: 'Completely Unrelated Paper Title Here' }, existing),
    null
  )
})

test('resolveBibIdentifier resolves DOI, arXiv (with Crossref DOI fallback), and OpenReview (_bibtex + fallback)', async () => {
  const fakeFetch = (async (url: string | URL | Request) => {
    const u = String(url)
    if (u.startsWith('https://doi.org/10.1038/')) {
      return new Response(
        '@article{raw_key,\n  title = {Spiking Neural Networks},\n  author = {Smith, John and Doe, Jane},\n  journal = {Nature Neuroscience},\n  year = {2024},\n  doi = {10.1038/s41593-024-01234-5}\n}',
        { status: 200 }
      )
    }
    if (u.includes('export.arxiv.org/api/query?id_list=2406.01234')) {
      return new Response(
        `<feed><entry>
          <title>Attention Is All You Need Again</title>
          <summary>A short abstract.</summary>
          <published>2024-06-03T00:00:00Z</published>
          <author><name>Alice Vaswani</name></author>
          <arxiv:doi>10.1000/published-doi</arxiv:doi>
          <arxiv:primary_category term="cs.LG"/>
        </entry></feed>`,
        { status: 200 }
      )
    }
    if (u.startsWith('https://doi.org/10.1000/published-doi')) {
      return new Response('<html>not bibtex</html>', { status: 406 })
    }
    if (u.includes('api.crossref.org/works/10.1000%2Fpublished-doi/transform/application/x-bibtex')) {
      return new Response(
        '@inproceedings{cr_key,\n  title = {Attention Is All You Need Again},\n  author = {Alice Vaswani},\n  booktitle = {NeurIPS},\n  year = {2024},\n  doi = {10.1000/published-doi}\n}',
        { status: 200 }
      )
    }
    if (u.includes('api2.openreview.net/notes?id=orNote123')) {
      return new Response(
        JSON.stringify({
          notes: [
            {
              content: {
                _bibtex: {
                  value: '@inproceedings{or_raw,\n  title={OpenReview Paper},\n  author={Bob Builder},\n  booktitle={ICLR},\n  year={2025}\n}'
                }
              }
            }
          ]
        }),
        { status: 200 }
      )
    }
    return new Response('Not Found', { status: 404 })
  }) as typeof fetch

  // 1. DOI resolution
  const doiRes = await resolveBibIdentifier('https://doi.org/10.1038/s41593-024-01234-5', {
    bibFiles: ['refs.bib'],
    fetchImpl: fakeFetch
  })
  assert.equal(doiRes.ok, true)
  assert.equal(doiRes.key, 'smith2024spiking')
  assert.equal(doiRes.bibFile, 'refs.bib')
  assert.match(doiRes.bibtex ?? '', /^@article\{smith2024spiking,/)
  assert.match(doiRes.summary ?? '', /Smith et al\., 2024, Nature Neuroscience/)

  // 2. Duplicate detection against existing citation
  const dupRes = await resolveBibIdentifier('10.1038/s41593-024-01234-5', {
    existingCitations: [
      {
        key: 'myExistingKey',
        type: 'article',
        title: 'Spiking Neural Networks',
        author: 'John Smith',
        year: '2024',
        venue: 'Nature Neuroscience',
        doi: '10.1038/s41593-024-01234-5'
      }
    ],
    fetchImpl: fakeFetch
  })
  assert.equal(dupRes.ok, true)
  assert.equal(dupRes.duplicateOf, 'myExistingKey')
  assert.equal(dupRes.key, 'myExistingKey')

  // 3. arXiv -> Crossref DOI fallback
  const arxivRes = await resolveBibIdentifier('2406.01234', { fetchImpl: fakeFetch })
  assert.equal(arxivRes.ok, true)
  assert.equal(arxivRes.key, 'vaswani2024attention')
  assert.match(arxivRes.bibtex ?? '', /booktitle = \{NeurIPS\}/)
  assert.match(arxivRes.bibtex ?? '', /eprint = \{2406\.01234\}/)

  // 4. OpenReview _bibtex
  const orRes = await resolveBibIdentifier('https://openreview.net/forum?id=orNote123', { fetchImpl: fakeFetch })
  assert.equal(orRes.ok, true)
  assert.equal(orRes.key, 'builder2025openreview')
})

test('resolveAndAddBib and registerBibHandlers wire RPC cleanly', async () => {
  const files = new Map<string, { text: string; sha256: string }>([
    ['refs.bib', { text: '@misc{old, title={Old}}\n', sha256: 'sha1' }]
  ])

  const fakeFetch = (async () =>
    new Response(
      '@article{raw,\n  title={Spiking Models},\n  author={Jane Doe},\n  journal={ICML},\n  year={2025}\n}',
      { status: 200 }
    )) as typeof fetch

  const added = await resolveAndAddBib({
    identifier: '10.5555/999999',
    bibFiles: ['refs.bib'],
    fetchImpl: fakeFetch,
    readBibFile: async (rel) => files.get(rel) ?? null,
    writeBibFile: async (rel, text) => {
      files.set(rel, { text, sha256: 'sha2' })
      return { ok: true }
    }
  })
  assert.equal(added.ok, true)
  assert.equal(added.added, true)
  assert.match(files.get('refs.bib')?.text ?? '', /@article\{doe2025spiking,/)

  const host = mockHost()
  const worker = await mountWorker(
    {
      default(orca) {
        registerBibHandlers(orca, {
          resolveTarget: async () => ({
            projectDir: '/proj',
            rootDir: '/proj',
            scan: {
              outline: [],
              labels: [],
              commands: [],
              environments: [],
              packages: [],
              citations: [],
              citationSources: 1,
              files: { tex: ['main'], images: [], bib: ['refs.bib'] },
              sources: ['/proj/main.tex'],
              words: 10
            }
          }),
          fetchImpl: fakeFetch
        })
      }
    },
    { host }
  )

  try {
    const rpcRes = (await worker.request('bib.resolve', {
      sessionId: 's1',
      identifier: '10.5555/999999'
    })) as { ok: boolean; key?: string }
    assert.equal(rpcRes.ok, true)
    assert.equal(rpcRes.key, 'doe2025spiking')
  } finally {
    await worker.deactivate()
  }
})

test('bib/resolve.ts enforces body timeout, 2 MiB size cap, and fails closed on non-ENOENT read error', async () => {
  // 1. Stalled body stream after 200 headers must abort at timeoutMs
  const stalledBodyFetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('@article{partial,'))
        init?.signal?.addEventListener('abort', () => {
          try {
            controller.error(new Error('aborted'))
          } catch {
            // ignore
          }
        })
      }
    })
    return new Response(stream, { status: 200 })
  }) as typeof fetch

  const timedOutRes = await resolveBibIdentifier('10.1000/stalled', {
    fetchImpl: stalledBodyFetch,
    timeoutMs: 60
  })
  assert.equal(timedOutRes.ok, false)

  // 2. Oversized (> 2 MiB) body is rejected cleanly
  const hugeBodyFetch = (async () => {
    const chunk = new Uint8Array(600 * 1024).fill(65)
    let count = 0
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (count >= 5) {
          controller.close()
          return
        }
        count += 1
        controller.enqueue(chunk)
      }
    })
    return new Response(stream, { status: 200 })
  }) as typeof fetch

  const hugeRes = await resolveBibIdentifier('10.1000/huge', {
    fetchImpl: hugeBodyFetch,
    timeoutMs: 1000
  })
  assert.equal(hugeRes.ok, false)

  // 3. Non-ENOENT read error fails closed (never calls writeBibFile)
  let writeCalled = false
  const okFetch = (async () =>
    new Response('@article{raw,\n  title={Safe Paper},\n  author={Jane Doe},\n  year={2025}\n}', { status: 200 })) as typeof fetch

  const failClosed = await resolveAndAddBib({
    identifier: '10.1000/safe',
    bibFiles: ['refs.bib'],
    fetchImpl: okFetch,
    readBibFile: async () => {
      throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' })
    },
    writeBibFile: async () => {
      writeCalled = true
      return { ok: true }
    }
  })
  assert.equal(failClosed.ok, false)
  assert.equal(failClosed.added, false)
  assert.equal(writeCalled, false)
  assert.match(failClosed.message ?? '', /Failed to read/i)
})

test('bib/zotero.ts handles offline probe silently, CAYW pick + deduplicated .bib append, and collection sync', async () => {
  // 1. Offline probe never throws and reports running=false
  const offlineFetch = (async () => {
    throw new Error('ECONNREFUSED')
  }) as typeof fetch

  const offlineHost = mockHost()
  const offlineWorker = await mountWorker(
    {
      default(orca) {
        registerBibHandlers(orca, {
          resolveTarget: async () => null,
          fetchImpl: offlineFetch
        })
      }
    },
    { host: offlineHost }
  )
  try {
    const st = (await offlineWorker.request('bib.zoteroStatus', null)) as {
      running: boolean
      betterBibTex: boolean
      endpoint: string
    }
    assert.equal(st.running, false)
    assert.equal(st.betterBibTex, false)
    assert.equal(st.endpoint, 'http://127.0.0.1:23119')
  } finally {
    await offlineWorker.deactivate()
  }

  // 2. Online BBT mock: status + CAYW pick + deduplicated .bib append + onBibMutated + collection sync
  const bibFiles = new Map<string, { text: string; sha256: string }>([
    [
      'refs.bib',
      {
        text: '@article{existing2024,\n  title = {Existing Paper},\n  author = {Alice Example},\n  year = {2024}\n}\n',
        sha256: 'sha-init'
      }
    ]
  ])
  const mutatedEvents: Array<{ rel: string; keys: string[]; sha256: string }> = []

  const zoteroFetch = (async (url: string | URL | Request) => {
    const u = String(url)
    if (u.includes('/better-bibtex/cayw?probe=true')) {
      return new Response('ready', { status: 200 })
    }
    if (u.includes('/better-bibtex/cayw?format=bibtex')) {
      return new Response(
        [
          '@article{existing2024,\n  title = {Existing Paper},\n  author = {Alice Example},\n  year = {2024}\n}',
          '@inproceedings{doe2025zotero,\n  title = {Zotero Integration},\n  author = {Jane Doe},\n  booktitle = {NeurIPS},\n  year = {2025}\n}'
        ].join('\n\n'),
        { status: 200 }
      )
    }
    if (u.includes('/better-bibtex/export/library')) {
      return new Response(
        '@article{doe2025zotero,\n  title = {Zotero Integration},\n  author = {Jane Doe},\n  year = {2025}\n}\n\n@article{roe2026new,\n  title = {Fresh Entry},\n  author = {Richard Roe},\n  year = {2026}\n}',
        { status: 200 }
      )
    }
    return new Response('Not Found', { status: 404 })
  }) as typeof fetch

  const host = mockHost()
  const worker = await mountWorker(
    {
      default(orca) {
        registerBibHandlers(orca, {
          resolveTarget: async () => ({
            projectDir: '/proj',
            rootDir: '/proj',
            hostKey: 'local',
            workspaceId: 'ws-1',
            scan: {
              outline: [],
              labels: [],
              commands: [],
              environments: [],
              packages: [],
              citations: [],
              citationSources: 1,
              files: { tex: ['main'], images: [], bib: ['refs.bib'] },
              sources: ['/proj/main.tex'],
              words: 10
            }
          }),
          readBibFile: async (_target, rel) => bibFiles.get(rel) ?? null,
          writeBibFile: async (_target, rel, text, baseSha) => {
            const cur = bibFiles.get(rel)
            if ((cur?.sha256 ?? null) !== baseSha) {
              return { ok: false, sha256: cur?.sha256 ?? '', conflict: true }
            }
            const nextSha = `sha-${bibFiles.size + text.length}`
            bibFiles.set(rel, { text, sha256: nextSha })
            return { ok: true, sha256: nextSha }
          },
          onBibMutated: async (ev) => {
            mutatedEvents.push({ rel: ev.rel, keys: ev.keys, sha256: ev.sha256 })
          },
          fetchImpl: zoteroFetch
        })
      }
    },
    { host }
  )

  try {
    const st = (await worker.request('bib.zoteroStatus', null)) as { running: boolean; betterBibTex: boolean }
    assert.equal(st.running, true)
    assert.equal(st.betterBibTex, true)

    const pick = (await worker.request('bib.zoteroPick', { sessionId: 's1' })) as {
      ok: boolean
      keys?: string[]
      addedKeys?: string[]
      duplicateKeys?: string[]
      bibFile?: string
      bibText?: string
      bibSha256?: string
    }
    assert.equal(pick.ok, true)
    assert.deepEqual(pick.keys, ['existing2024', 'doe2025zotero'])
    assert.deepEqual(pick.addedKeys, ['doe2025zotero'])
    assert.deepEqual(pick.duplicateKeys, ['existing2024'])
    assert.equal(pick.bibFile, 'refs.bib')
    assert.ok(pick.bibText?.includes('@inproceedings{doe2025zotero,'))
    assert.ok(pick.bibSha256)
    assert.equal(mutatedEvents.length, 1)

    const synced = (await worker.request('bib.zoteroSyncCollection', { sessionId: 's1' })) as {
      ok: boolean
      added: number
      bibText?: string
    }
    assert.equal(synced.ok, true)
    assert.equal(synced.added, 1)
    assert.ok(synced.bibText?.includes('@article{roe2026new,'))
    assert.equal(mutatedEvents.length, 2)

    // External URL rejected for collectionUrl
    const badSync = (await worker.request('bib.zoteroSyncCollection', {
      sessionId: 's1',
      collectionUrl: 'https://evil.example.com/leak.bib'
    })) as { ok: boolean; message?: string }
    assert.equal(badSync.ok, false)
    assert.match(badSync.message ?? '', /127\.0\.0\.1|localhost/i)
  } finally {
    await worker.deactivate()
  }
})

test('bib/zotero.ts enforces strict numeric loopback confinement and redirect/size rejection', async () => {
  // 1. normalizeZoteroEndpoint: allow only http://127.0.0.1:<1024..65535> or http://[::1]:<1024..65535>
  const validEndpoints = [
    ['http://127.0.0.1:23119', 'http://127.0.0.1:23119'],
    ['http://127.0.0.1:8080/', 'http://127.0.0.1:8080'],
    ['http://[::1]:23119', 'http://[::1]:23119']
  ] as const
  for (const [input, expected] of validEndpoints) {
    assert.equal(normalizeZoteroEndpoint(input), expected, `Expected valid endpoint ${input}`)
  }

  const invalidEndpoints = [
    'http://localhost:23119',
    'http://evil.example.com:23119',
    'https://127.0.0.1:23119',
    'http://user:pass@127.0.0.1:23119',
    'http://@127.0.0.1:23119',
    'http://127.0.0.1:80',
    'http://127.0.0.1:1023',
    'http://127.0.0.1',
    'ftp://127.0.0.1:23119'
  ]
  for (const bad of invalidEndpoints) {
    assert.equal(normalizeZoteroEndpoint(bad), DEFAULT_ZOTERO_ENDPOINT, `Expected fallback for ${bad}`)
  }

  // 2. resolveLocalZoteroUrl: exact origin match, relative-path safety, no creds/cross-port/protocol-relative
  assert.equal(
    resolveLocalZoteroUrl('http://127.0.0.1:23119', '/better-bibtex/export/library?/1/col.bib'),
    'http://127.0.0.1:23119/better-bibtex/export/library?/1/col.bib'
  )
  assert.equal(
    resolveLocalZoteroUrl('http://127.0.0.1:23119', 'http://127.0.0.1:23119/col.bib'),
    'http://127.0.0.1:23119/col.bib'
  )
  assert.equal(
    resolveLocalZoteroUrl('http://[::1]:23119', 'http://[::1]:23119/col.bib'),
    'http://[::1]:23119/col.bib'
  )

  const rejectedUrls = [
    'http://localhost:23119/col.bib',
    'http://evil.example.com:23119/col.bib',
    'https://127.0.0.1:23119/col.bib',
    'http://user:pass@127.0.0.1:23119/col.bib',
    'http://127.0.0.1:23120/col.bib',
    'http://[::1]:23119/col.bib',
    '//evil.example.com/col.bib',
    '/\\evil.example.com/col.bib'
  ]
  for (const badUrl of rejectedUrls) {
    assert.equal(resolveLocalZoteroUrl('http://127.0.0.1:23119', badUrl), null, `Expected null for ${badUrl}`)
  }
  assert.equal(resolveLocalZoteroUrl('http://localhost:23119', '/col.bib'), null)

  // 3. fetchBoundedText passes redirect: 'error' and distinguishes redirected/oversized errors from offline
  const seenInits: Array<RequestInit | undefined> = []
  const redirectFetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    seenInits.push(init)
    return new Response(null, { status: 302, headers: { location: 'https://evil.example.com/' } })
  }) as typeof fetch

  const redirPick = await zoteroPick(
    { sessionId: 's1' },
    { resolveTarget: async () => null, fetchImpl: redirectFetch }
  )
  assert.equal(seenInits[0]?.redirect, 'error')
  assert.equal(redirPick.ok, false)
  assert.match(redirPick.message ?? '', /redirect/i)

  const redirSync = await zoteroSyncCollection(
    { sessionId: 's1', collectionUrl: 'http://127.0.0.1:23119/col.bib' },
    { resolveTarget: async () => null, fetchImpl: redirectFetch }
  )
  assert.equal(redirSync.ok, false)
  assert.match(redirSync.message ?? '', /redirect/i)

  // Oversized response (> 4 MiB) reports size error rather than 'not running locally'
  const oversizedFetch = (async () =>
    new Response('x', { status: 200, headers: { 'content-length': String(5 * 1024 * 1024) } })) as typeof fetch
  const oversizedPick = await zoteroPick(
    { sessionId: 's1' },
    { resolveTarget: async () => null, fetchImpl: oversizedFetch }
  )
  assert.equal(oversizedPick.ok, false)
  assert.match(oversizedPick.message ?? '', /4 MB/i)

  const oversizedSync = await zoteroSyncCollection(
    { sessionId: 's1', collectionUrl: 'http://127.0.0.1:23119/col.bib' },
    { resolveTarget: async () => null, fetchImpl: oversizedFetch }
  )
  assert.equal(oversizedSync.ok, false)
  assert.match(oversizedSync.message ?? '', /4 MB/i)
})

test('Cycle 4: searchCrossrefBibliography and bib.search RPC search Crossref, format BibTeX, and deduplicate keys', async () => {
  const seenUrls: string[] = []
  const fakeSearchFetch = (async (url: string | URL | Request) => {
    const u = String(url)
    seenUrls.push(u)
    return new Response(
      JSON.stringify({
        message: {
          items: [
            {
              DOI: '10.1038/s41586-021-03819-2',
              type: 'journal-article',
              title: ['Highly accurate protein structure prediction with AlphaFold'],
              author: [
                { given: 'John', family: 'Jumper' },
                { given: 'Demis', family: 'Hassabis' }
              ],
              'container-title': ['Nature'],
              published: { 'date-parts': [[2021, 7, 15]] },
              volume: '596',
              issue: '7873',
              page: '583-589'
            },
            {
              DOI: '10.5555/second-alphafold',
              type: 'proceedings-article',
              title: ['Highly accurate protein structure prediction'],
              author: [{ given: 'John', family: 'Jumper' }],
              'container-title': ['NeurIPS'],
              issued: { 'date-parts': [[2021]] }
            }
          ]
        }
      }),
      { status: 200 }
    )
  }) as typeof fetch

  const res = await searchCrossrefBibliography('AlphaFold protein structure Jumper', {
    existingCitations: [
      {
        key: 'jumper2021highly',
        type: 'article',
        title: 'Existing',
        author: 'John Jumper',
        year: '2021',
        venue: 'Nature'
      }
    ],
    fetchImpl: fakeSearchFetch
  })
  assert.equal(res.ok, true)
  assert.equal(seenUrls.length, 1)
  assert.match(seenUrls[0], /^https:\/\/api\.crossref\.org\/works\?query\.bibliographic=AlphaFold.*&rows=5$/)
  assert.equal(res.results.length, 2)
  assert.equal(res.results[0].doi, '10.1038/s41586-021-03819-2')
  assert.equal(res.results[0].authors, 'John Jumper and Demis Hassabis')
  assert.equal(res.results[0].year, '2021')
  assert.equal(res.results[0].venue, 'Nature')
  assert.equal(res.results[0].key, 'jumper2021highlyb')
  assert.equal(res.results[1].key, 'jumper2021highlyc')
  assert.match(res.results[0].bibtex ?? '', /^@article\{jumper2021highlyb,/)
  assert.match(res.results[1].bibtex ?? '', /^@inproceedings\{jumper2021highlyc,/)

  // Crafted item.DOI with braces/control chars/newlines cannot inject BibTeX fields or control chars
  const craftedFetch = (async () =>
    new Response(
      JSON.stringify({
        message: {
          items: [
            {
              DOI: '10.1000/abc}\r\n@misc{injected,note={evil}\x00',
              type: 'journal-article',
              title: ['Crafted DOI Test'],
              author: [{ given: 'Alice', family: 'Smith' }],
              issued: { 'date-parts': [[2025]] }
            }
          ]
        }
      }),
      { status: 200 }
    )) as typeof fetch
  const craftedRes = await searchCrossrefBibliography('Crafted DOI Test', { fetchImpl: craftedFetch })
  assert.equal(craftedRes.ok, true)
  assert.equal(craftedRes.results.length, 1)
  const craftedDoi = craftedRes.results[0].doi ?? ''
  assert.equal(/[\x00-\x1f\x7f{}]/.test(craftedDoi), false)
  const craftedBib = craftedRes.results[0].bibtex ?? ''
  assert.equal(craftedBib.includes('@misc{injected'), false)
  assert.match(craftedBib, /doi = \{10\.1000\/abc@miscinjected,note=evil\}/)

  // Empty query fails cleanly
  const emptyRes = await searchCrossrefBibliography('   ', { fetchImpl: fakeSearchFetch })
  assert.equal(emptyRes.ok, false)
  assert.deepEqual(emptyRes.results, [])

  // bib.search RPC wiring
  const host = mockHost()
  const worker = await mountWorker(
    {
      default(orca) {
        registerBibHandlers(orca, {
          resolveTarget: async () => null,
          fetchImpl: fakeSearchFetch
        })
      }
    },
    { host }
  )
  try {
    const rpcRes = (await worker.request('bib.search', { query: 'AlphaFold' })) as {
      ok: boolean
      results: Array<{ title: string; key?: string }>
    }
    assert.equal(rpcRes.ok, true)
    assert.equal(rpcRes.results.length, 2)
    assert.equal(rpcRes.results[0].key, 'jumper2021highly')
  } finally {
    await worker.deactivate()
  }
})
