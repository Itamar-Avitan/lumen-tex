// SPDX-License-Identifier: MIT
// Portions derived from wooseungw/rich-tex-editor (MIT, © 2026 Seungwoo Woo); modified for Lumen TeX.

import type { Translation } from './en'

/** Japanese (日本語) — document terms for `\babel`/`\polyglossia` Visual-mode rendering. */
export const ja: Translation = {
  doc: {
    figure: '図',
    table: '表',
    algorithm: 'アルゴリズム',
    listing: 'リスト',
    equation: '式',
    section: '節',
    paragraph: '段落',
    item: '項目',
    footnote: '脚注',
    part: '部',
    chapter: '章',
    appendix: '付録',
    proof: '証明',
    abstract: '概要',
    references: '参考文献',
    bibliography: '参考文献',
    contents: '目次',
    numbered: '{name}{n}',
    partHeading: '第{n}部',
    chapterHeading: '第{n}章',
    appendixHeading: '{name}{n}',
    theorems: {
      theorem: '定理',
      lemma: '補題',
      proposition: '命題',
      corollary: '系',
      conjecture: '予想',
      claim: '主張',
      fact: '事実',
      definition: '定義',
      example: '例',
      exercise: '演習',
      problem: '問題',
      assumption: '仮定',
      axiom: '公理',
      hypothesis: '仮説',
      question: '問',
      notation: '記法',
      remark: '注意',
      note: '注',
      observation: '観察'
    }
  }
}
