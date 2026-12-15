// SPDX-License-Identifier: MIT
// Portions derived from wooseungw/rich-tex-editor (MIT, © 2026 Seungwoo Woo); modified for Lumen TeX.

import type { Translation } from './en'

/** Traditional Chinese (繁體中文, Taiwan) — document terms for `\babel`/`\polyglossia` Visual-mode rendering. */
export const zhHant: Translation = {
  doc: {
    figure: '圖',
    table: '表',
    algorithm: '演算法',
    listing: '程式碼',
    equation: '公式',
    section: '節',
    paragraph: '段落',
    item: '項',
    footnote: '註腳',
    part: '部分',
    chapter: '章',
    appendix: '附錄',
    proof: '證明',
    abstract: '摘要',
    references: '參考文獻',
    bibliography: '參考文獻',
    contents: '目錄',
    numbered: '{name} {n}',
    partHeading: '第{n}部分',
    chapterHeading: '第{n}章',
    appendixHeading: '{name} {n}',
    theorems: {
      theorem: '定理',
      lemma: '引理',
      proposition: '命題',
      corollary: '推論',
      conjecture: '猜想',
      claim: '斷言',
      fact: '事實',
      definition: '定義',
      example: '例',
      exercise: '習題',
      problem: '問題',
      assumption: '假設',
      axiom: '公理',
      hypothesis: '假說',
      question: '問題',
      notation: '記號',
      remark: '註記',
      note: '註',
      observation: '觀察'
    }
  }
}
