// SPDX-License-Identifier: MIT
// Portions derived from wooseungw/rich-tex-editor (MIT, © 2026 Seungwoo Woo); modified for Lumen TeX.

import type { Translation } from './en'

/** Simplified Chinese (简体中文) — document terms for `\babel`/`\polyglossia` Visual-mode rendering. */
export const zhHans: Translation = {
  doc: {
    figure: '图',
    table: '表',
    algorithm: '算法',
    listing: '代码',
    equation: '公式',
    section: '节',
    paragraph: '段落',
    item: '项',
    footnote: '脚注',
    part: '部分',
    chapter: '章',
    appendix: '附录',
    proof: '证明',
    abstract: '摘要',
    references: '参考文献',
    bibliography: '参考文献',
    contents: '目录',
    numbered: '{name} {n}',
    partHeading: '第{n}部分',
    chapterHeading: '第{n}章',
    appendixHeading: '{name} {n}',
    theorems: {
      theorem: '定理',
      lemma: '引理',
      proposition: '命题',
      corollary: '推论',
      conjecture: '猜想',
      claim: '断言',
      fact: '事实',
      definition: '定义',
      example: '例',
      exercise: '习题',
      problem: '问题',
      assumption: '假设',
      axiom: '公理',
      hypothesis: '假说',
      question: '问题',
      notation: '记号',
      remark: '注记',
      note: '注',
      observation: '观察'
    }
  }
}
