import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  VIRTUAL_RESULTS_FILENAME,
  buildResultsBridge,
  generateResultsTex,
  parseResultsFile,
  parseResultsMagicComment
} from './results'

test('parseResultsMagicComment extracts relative path and rejects traversal', () => {
  assert.equal(parseResultsMagicComment('% !LUMEN results = results/metrics.json\n\\documentclass{article}'), 'results/metrics.json')
  assert.equal(parseResultsMagicComment('%!lumen results="data/table.csv"'), 'data/table.csv')
  assert.equal(parseResultsMagicComment('% !LUMEN results = ../secret.json'), null)
  assert.equal(parseResultsMagicComment('% !LUMEN results = /etc/passwd'), null)
  assert.equal(parseResultsMagicComment('\\documentclass{article}'), null)
})

test('parseResultsFile flattens nested JSON and parses CSV/TSV tables', () => {
  const jsonEntries = parseResultsFile(
    'results/metrics.json',
    JSON.stringify({ cifar: { acc: 93.4, loss: 0.12 }, params: ['1M', '2M'] })
  )
  assert.deepEqual(jsonEntries, [
    { key: 'cifar.acc', value: '93.4' },
    { key: 'cifar.loss', value: '0.12' },
    { key: 'params.0', value: '1M' },
    { key: 'params.1', value: '2M' }
  ])

  const csvKeyVal = parseResultsFile('metrics.csv', 'key,value\ncifar.acc,94.1%\nf1,0.89\n')
  assert.deepEqual(csvKeyVal, [
    { key: 'cifar.acc', value: '94.1%' },
    { key: 'f1', value: '0.89' }
  ])

  const tsvTable = parseResultsFile('metrics.tsv', 'model\tacc\tloss\nresnet\t92.5\t0.21\nvit\t94.8\t0.15\n')
  assert.deepEqual(tsvTable, [
    { key: 'resnet.acc', value: '92.5' },
    { key: 'resnet.loss', value: '0.21' },
    { key: 'vit.acc', value: '94.8' },
    { key: 'vit.loss', value: '0.15' }
  ])
})

test('generateResultsTex defines \\res{key} with escaped LaTeX values', () => {
  const tex = generateResultsTex(
    [
      { key: 'cifar.acc', value: '93.4%' },
      { key: 'note', value: 'a_b & $1' }
    ],
    'results/metrics.json'
  )
  assert.match(tex, /\\providecommand\{\\res\}\[1\]/)
  assert.match(tex, /\\@namedef\{lumen@res@cifar\.acc\}\{93\.4\\%\}/)
  assert.match(tex, /\\@namedef\{lumen@res@note\}\{a\\_b \\& \\\$1\}/)
})

test('regression: generateResultsTex does not double-escape braces of \\textbackslash{} on backslash values', () => {
  const tex = generateResultsTex([{ key: 'sym', value: 'a\\b & 95%' }], 'metrics.json')
  assert.equal(tex.includes('\\textbackslash\\{\\}'), false)
  assert.ok(tex.includes('\\@namedef{lumen@res@sym}{a\\textbackslash{}b \\& 95\\%}'))
})

test('buildResultsBridge returns virtual overlay and tracks staleness', async () => {
  const mainTex = '% !LUMEN results = results/metrics.json\n\\documentclass{article}\n\\input{lumen-results}\n'

  const fresh = await buildResultsBridge({
    mainTexText: mainTex,
    readFileWithStat: async () => ({ text: '{"cifar":{"acc":93.4}}', mtimeMs: 1000 }),
    lastCompiledAt: 2000
  })
  assert.ok(fresh)
  assert.equal(fresh.virtualRel, VIRTUAL_RESULTS_FILENAME)
  assert.equal(fresh.data.sourceFile, 'results/metrics.json')
  assert.equal(fresh.data.stale, false)
  assert.deepEqual(fresh.data.entries, [{ key: 'cifar.acc', value: '93.4' }])

  const stale = await buildResultsBridge({
    mainTexText: mainTex,
    readFileWithStat: async () => ({ text: '{"cifar":{"acc":95.0}}', mtimeMs: 3000 }),
    lastCompiledAt: 2000
  })
  assert.equal(stale?.data.stale, true)

  const missing = await buildResultsBridge({
    mainTexText: mainTex,
    readFileWithStat: async () => null
  })
  assert.equal(missing?.data.stale, true)
  assert.deepEqual(missing?.data.entries, [])
})

test('generateResultsTex protects & and _ inside lumen@res@ keys with \\detokenize', () => {
  const tex = generateResultsTex(
    [
      { key: 'model_f1', value: '0.94' },
      { key: 'a&b', value: '12%' },
      { key: 'plain.acc', value: '99' }
    ],
    'metrics.json'
  )
  assert.ok(tex.includes('\\@ifundefined{lumen@res@\\detokenize{#1}}'))
  assert.ok(tex.includes('\\@namedef{lumen@res@\\detokenize{model_f1}}{0.94}'))
  assert.ok(tex.includes('\\@namedef{lumen@res@\\detokenize{a&b}}{12\\%}'))
  assert.ok(tex.includes('\\@namedef{lumen@res@plain.acc}{99}'))
})
