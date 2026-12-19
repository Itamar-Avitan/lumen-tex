// SPDX-License-Identifier: MIT
// Portions derived from wooseungw/rich-tex-editor (MIT, © 2026 Seungwoo Woo); modified for Lumen TeX.
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { JobQueue } from './cache'
import { run } from './compile'
import { sanitizeSvg } from './svg'
import { pdfConverter, type Toolchain } from './toolchain'

const MAX_SVG_BYTES = 16 * 1024 * 1024
const TIMEOUT_MS = 20000
const KEPT_BYTES = 64 * 1024 * 1024
const MAX_DRAWN_ENTRIES = 256

export class PdfDrawings {
  private readonly drawn = new Map<string, Promise<Buffer | null>>()
  private readonly sizes = new Map<string, number>()
  private bytes = 0
  private readonly queue = new JobQueue<Buffer | null>(2)

  constructor(private readonly tools: () => Promise<Toolchain>) {}

  async available(): Promise<boolean> {
    return pdfConverter(await this.tools()) !== null
  }

  svg(file: string, stat: { size: number; mtimeMs: number }): Promise<Buffer | null> {
    const key = `${file}\0${stat.size}\0${stat.mtimeMs}`
    const hit = this.drawn.get(key)
    if (hit) {
      this.drawn.delete(key)
      this.drawn.set(key, hit)
      return hit
    }
    const entryPromise = this.queue.run(key, () => this.convert(file)).then(
      (svg) => {
        if (!svg) {
          if (this.drawn.get(key) === entryPromise) this.drawn.delete(key)
          return null
        }
        if (this.drawn.get(key) !== entryPromise) {
          return svg
        }
        const prevSize = this.sizes.get(key) ?? 0
        this.sizes.set(key, svg.length)
        this.bytes += svg.length - prevSize
        this.evictOverBudget(key)
        return svg
      },
      (err) => {
        if (this.drawn.get(key) === entryPromise) this.drawn.delete(key)
        throw err
      }
    )
    this.drawn.set(key, entryPromise)
    this.evictOverBudget(key)
    return entryPromise
  }

  private evictOverBudget(keepKey: string): void {
    for (const k of this.drawn.keys()) {
      if (this.drawn.size <= MAX_DRAWN_ENTRIES && this.bytes <= KEPT_BYTES) break
      if (k === keepKey) continue
      const size = this.sizes.get(k)
      if (this.drawn.size > MAX_DRAWN_ENTRIES || size !== undefined) {
        this.drawn.delete(k)
        if (size !== undefined) {
          this.sizes.delete(k)
          this.bytes -= size
        }
      }
    }
  }

  private async convert(file: string): Promise<Buffer | null> {
    const converter = pdfConverter(await this.tools())
    if (!converter) return null
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'lumen-tex-pdf-'))
    try {
      const args = converter.kind === 'pdftocairo' ? ['-svg', '-f', '1', '-l', '1', file, 'page.svg'] : ['draw', '-F', 'svg', '-o', 'page.svg', file, '1']
      const env: NodeJS.ProcessEnv = { PATH: path.dirname(converter.program), HOME: process.env.HOME, TMPDIR: process.env.TMPDIR, LANG: process.env.LANG }
      const done = await run(converter.program, args, cwd, env, TIMEOUT_MS)
      if (done.timedOut || done.tooLarge || done.cancelled) return null
      const out = path.join(cwd, 'page.svg')
      const stat = await fs.stat(out).catch(() => null)
      if (!stat?.isFile() || stat.size === 0 || stat.size > MAX_SVG_BYTES) return null
      const svg = sanitizeSvg(await fs.readFile(out, 'utf8'))
      return /<svg\b/.test(svg) ? Buffer.from(svg, 'utf8') : null
    } finally {
      await fs.rm(cwd, { recursive: true, force: true }).catch(() => undefined)
    }
  }
}
