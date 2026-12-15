// SPDX-License-Identifier: MIT
// Portions derived from wooseungw/rich-tex-editor (MIT, © 2026 Seungwoo Woo); modified for Lumen TeX.
import { findToolchain, type Toolchain } from './toolchain'

export class ToolchainCache {
  private tools: Promise<Toolchain> | null = null
  private at = 0
  private found = false

  get(refresh = false): Promise<Toolchain> {
    if (!this.tools || refresh || (!this.found && Date.now() - this.at > 60000)) {
      this.at = Date.now()
      this.tools = findToolchain()
        .catch((): Toolchain => ({ bin: {}, postscript: false, distribution: 'TeX' }))
        .then((t) => {
          this.found = !!(t.bin.latex || t.bin.xelatex || t.bin.lualatex)
          return t
        })
    }
    return this.tools
  }
}
