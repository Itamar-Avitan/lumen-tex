// Bundles src/main.ts -> editor/app.js and copies KaTeX + pdf.js vendor assets into editor/vendor/.
// Orca loads plugin files directly from disk, so editor/app.js and editor/vendor/ are committed.
// Files are written only when their bytes change to avoid unnecessary editor reloads.
import { context } from 'esbuild'
import { access, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const require = createRequire(import.meta.url)
const entryFile = join(root, 'src/main.ts')

async function exists(path) {
  try {
    await access(path)
    return true
  } catch {
    return false
  }
}

async function writeIfChanged(path, data) {
  const bytes = typeof data === 'string' ? Buffer.from(data) : Buffer.from(data)
  const current = await readFile(path).catch(() => null)
  if (current && current.equals(bytes)) return false
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, bytes)
  return true
}

async function mirror(dest, files) {
  let changed = 0
  for (const [name, source] of Object.entries(files)) {
    if (await writeIfChanged(join(dest, name), await readFile(source))) changed++
  }
  const existing = await readdir(dest, { recursive: true, withFileTypes: true }).catch(() => [])
  for (const entry of existing) {
    if (!entry.isFile()) continue
    const name = relative(dest, join(entry.parentPath ?? entry.path, entry.name))
    if (!(name in files)) {
      await rm(join(dest, name))
      changed++
    }
  }
  const folders = existing
    .filter((entry) => entry.isDirectory())
    .map((entry) => join(entry.parentPath ?? entry.path, entry.name))
  for (const folder of folders.sort((a, b) => b.length - a.length)) {
    if ((await readdir(folder)).length === 0) await rm(folder, { recursive: true })
  }
  return changed
}

async function katexVendorFiles() {
  const katex = dirname(require.resolve('katex/package.json'))
  const files = {
    'katex.min.css': join(katex, 'dist/katex.min.css'),
    LICENSE: join(katex, 'LICENSE')
  }
  for (const file of await readdir(join(katex, 'dist/fonts'))) {
    if (file.endsWith('.woff2')) files[`fonts/${file}`] = join(katex, 'dist/fonts', file)
  }
  return files
}

async function pdfjsVendorFiles() {
  const pdfjs = dirname(require.resolve('pdfjs-dist/package.json'))
  return {
    'pdf.min.mjs': join(pdfjs, 'build/pdf.min.mjs'),
    'pdf.worker.min.mjs': join(pdfjs, 'build/pdf.worker.min.mjs'),
    LICENSE: join(pdfjs, 'LICENSE')
  }
}

const katexChanges = await mirror(join(root, 'editor/vendor/katex'), await katexVendorFiles())
const pdfjsChanges = await mirror(join(root, 'editor/vendor/pdfjs'), await pdfjsVendorFiles())
console.log(`vendor/katex: ${katexChanges ? `${katexChanges} files updated` : 'unchanged'}`)
console.log(`vendor/pdfjs: ${pdfjsChanges ? `${pdfjsChanges} files updated` : 'unchanged'}`)

if (!(await exists(entryFile))) {
  console.log('src/main.ts not present yet; skipping app.js bundle.')
  process.exit(0)
}

const chunksDir = join(root, 'editor/chunks')

const options = {
  absWorkingDir: root,
  entryPoints: ['src/main.ts'],
  outdir: 'editor',
  entryNames: 'app',
  chunkNames: 'chunks/[name]-[hash]',
  bundle: true,
  splitting: true,
  format: 'esm',
  platform: 'browser',
  target: 'es2022',
  minify: true,
  sourcemap: false,
  metafile: true,
  charset: 'utf8',
  legalComments: 'eof',
  banner: {
    js: '// Lumen TeX: generated from src/ by scripts/build.mjs. Edit src/, not this file.\n// Includes CodeMirror, Lezer, KaTeX (MIT). See THIRD_PARTY_LICENSES.txt'
  },
  logLevel: 'warning',
  write: false,
  plugins: [
    {
      name: 'external-vendor',
      setup(build) {
        build.onResolve({ filter: /^pdfjs-dist$/ }, () => ({
          path: './vendor/pdfjs/pdf.min.mjs',
          external: true
        }))
        build.onResolve({ filter: /^\.\/vendor\// }, (args) => ({
          path: args.path,
          external: true
        }))
      }
    },
    {
      name: 'write-if-changed',
      setup(build) {
        build.onEnd(async (result) => {
          const producedPaths = new Set()
          let totalBytes = 0
          for (const file of result.outputFiles ?? []) {
            producedPaths.add(file.path)
            totalBytes += file.contents.length
            const wrote = await writeIfChanged(file.path, file.contents)
            console.log(`${wrote ? 'wrote' : 'unchanged'} ${relative(root, file.path)} (${(file.contents.length / 1024).toFixed(0)} KB)`)
          }
          // Remove stale files in editor/chunks/ from previous builds
          const existingChunks = await readdir(chunksDir, { withFileTypes: true }).catch(() => [])
          for (const entry of existingChunks) {
            if (!entry.isFile()) continue
            const p = join(chunksDir, entry.name)
            if (!producedPaths.has(p)) {
              await rm(p)
              console.log(`removed stale ${relative(root, p)}`)
            }
          }
          console.log(`bundle total: ${(totalBytes / 1024).toFixed(0)} KB across ${(result.outputFiles ?? []).length} file(s)`)
        })
      }
    }
  ]
}

const ctx = await context(options)
if (process.argv.includes('--watch')) {
  await ctx.watch()
} else {
  await ctx.rebuild()
  await ctx.dispose()
}
