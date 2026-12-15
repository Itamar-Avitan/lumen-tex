// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Itamar Avitan and Lumen TeX contributors.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { CustomFileGroup, ProjectFileEntry } from '../protocol'
import {
  baseNameOf,
  buildCategorizedView,
  buildFolderTree,
  collectHiddenSummaries,
  computeDropMoveTarget,
  isPathHidden,
  normalizeTreeRel,
  parentFolderOf
} from './file-tree-model'

const SAMPLE_FILES: ProjectFileEntry[] = [
  { rel: 'main.tex', name: 'main.tex', category: 'tex', size: 1200, mtimeMs: 1, editable: true },
  { rel: 'sections/intro.tex', name: 'intro.tex', category: 'tex', size: 800, mtimeMs: 1, editable: true },
  { rel: 'references.bib', name: 'references.bib', category: 'bib', size: 500, mtimeMs: 1, editable: true },
  { rel: 'figs/plot.png', name: 'plot.png', category: 'image', size: 5000, mtimeMs: 1, editable: false },
  { rel: 'venue_kit/example.tex', name: 'example.tex', category: 'tex', size: 900, mtimeMs: 1, editable: true },
  { rel: 'venue_kit/venue.sty', name: 'venue.sty', category: 'style', size: 400, mtimeMs: 1, editable: true }
]
const SAMPLE_DIRS = ['empty_dir', 'figs', 'sections', 'venue_kit', 'venue_kit/sub']

test('normalizeTreeRel, parentFolderOf, baseNameOf, and isPathHidden work for files and folders', () => {
  assert.equal(normalizeTreeRel('./sections\\intro.tex/'), 'sections/intro.tex')
  assert.equal(parentFolderOf('sections/intro.tex'), 'sections')
  assert.equal(parentFolderOf('main.tex'), '')
  assert.equal(baseNameOf('sections/intro.tex'), 'intro.tex')

  const hidden = ['venue_kit', 'figs/plot.png']
  assert.equal(isPathHidden('venue_kit', hidden), true)
  assert.equal(isPathHidden('venue_kit/example.tex', hidden), true)
  assert.equal(isPathHidden('venue_kit/sub', hidden), true)
  assert.equal(isPathHidden('figs/plot.png', hidden), true)
  assert.equal(isPathHidden('venue_kit_other/a.tex', hidden), false)
  assert.equal(isPathHidden('sections/intro.tex', hidden), false)
})

test('computeDropMoveTarget computes target path and rejects no-op or self-descendant drops', () => {
  assert.deepEqual(computeDropMoveTarget('sections/intro.tex', 'figs'), { ok: true, toRel: 'figs/intro.tex' })
  assert.deepEqual(computeDropMoveTarget('sections/intro.tex', ''), { ok: true, toRel: 'intro.tex' })
  assert.equal(computeDropMoveTarget('sections/intro.tex', 'sections').ok, false)
  assert.equal(computeDropMoveTarget('main.tex', '').ok, false)
  assert.equal(computeDropMoveTarget('venue_kit', 'venue_kit').ok, false)
  assert.equal(computeDropMoveTarget('venue_kit', 'venue_kit/sub').ok, false)
  assert.deepEqual(computeDropMoveTarget('venue_kit', 'sections'), { ok: true, toRel: 'sections/venue_kit' })
})

test('buildFolderTree includes empty folders, excludes hidden folders from main tree, and surfaces hidden matches on filter', () => {
  const hidden = ['venue_kit']
  const res = buildFolderTree(SAMPLE_FILES, SAMPLE_DIRS, hidden, '')
  const rootFolders = res.root.folders.map((d) => d.rel)
  const rootFiles = res.root.files.map((f) => f.rel)
  assert.ok(rootFolders.includes('empty_dir'))
  assert.ok(rootFolders.includes('sections'))
  assert.ok(rootFiles.includes('main.tex'))
  assert.ok(!rootFolders.includes('venue_kit'))
  assert.equal(res.root.fileCount, 4)
  assert.equal(res.hiddenRules.length, 1)
  assert.equal(res.hiddenRules[0]?.files.length, 2)
  assert.equal(res.hiddenMatchFiles.length, 0)

  // Search filter returns hidden matches separately so UI can show them with a hidden badge
  const filtered = buildFolderTree(SAMPLE_FILES, SAMPLE_DIRS, hidden, 'example')
  assert.equal(filtered.root.fileCount, 0)
  assert.deepEqual(
    filtered.hiddenMatchFiles.map((f) => f.rel),
    ['venue_kit/example.tex']
  )
})

test('buildCategorizedView puts Custom Groups first, avoids duplicate files, and excludes hidden items', () => {
  const customGroups: CustomFileGroup[] = [{ id: 'grp_draft', name: 'Core Draft', paths: ['main.tex', 'sections'] }]
  const view = buildCategorizedView(SAMPLE_FILES, SAMPLE_DIRS, customGroups, ['venue_kit'], '')
  assert.equal(view.customGroups.length, 1)
  assert.equal(view.customGroups[0]?.group.name, 'Core Draft')
  assert.deepEqual(
    view.customGroups[0]?.files.map((f) => f.rel),
    ['main.tex', 'sections/intro.tex']
  )
  // TeX Sources should not duplicate files already claimed by Core Draft or hidden in venue_kit
  assert.deepEqual(view.categories.tex, [])
  assert.deepEqual(
    view.categories.bib.map((f) => f.rel),
    ['references.bib']
  )
  assert.equal(view.hiddenRules.length, 1)
  assert.equal(view.hiddenRules[0]?.files.length, 2)
})

test('collectHiddenSummaries reports hidden folder descendant files and hidden files cleanly', () => {
  const summaries = collectHiddenSummaries(SAMPLE_FILES, SAMPLE_DIRS, ['venue_kit', 'figs/plot.png'])
  assert.equal(summaries.length, 2)
  const folder = summaries.find((s) => s.path === 'venue_kit')
  const file = summaries.find((s) => s.path === 'figs/plot.png')
  assert.ok(folder)
  assert.equal(folder.kind, 'dir')
  assert.equal(folder.files.length, 2)
  assert.ok(file)
  assert.equal(file.kind, 'file')
  assert.equal(file.files.length, 1)
})
