// SPDX-License-Identifier: MIT
// Portions derived from wooseungw/rich-tex-editor (MIT, © 2026 Seungwoo Woo); modified for Lumen TeX.

import type { Translation } from './en'

/** Korean (한국어) — document terms for `\babel`/`\polyglossia` Visual-mode rendering. */
export const ko: Translation = {
  doc: {
    figure: '그림',
    table: '표',
    algorithm: '알고리즘',
    listing: '코드',
    equation: '식',
    section: '절',
    paragraph: '문단',
    item: '항목',
    footnote: '각주',
    part: '부',
    chapter: '장',
    appendix: '부록',
    proof: '증명',
    abstract: '요약',
    references: '참고문헌',
    bibliography: '참고문헌',
    contents: '차례',
    numbered: '{name} {n}',
    partHeading: '제{n}부',
    chapterHeading: '제{n}장',
    appendixHeading: '{name} {n}',
    theorems: {
      theorem: '정리',
      lemma: '보조정리',
      proposition: '명제',
      corollary: '따름정리',
      conjecture: '추측',
      claim: '주장',
      fact: '사실',
      definition: '정의',
      example: '예',
      exercise: '연습문제',
      problem: '문제',
      assumption: '가정',
      axiom: '공리',
      hypothesis: '가설',
      question: '질문',
      notation: '표기',
      remark: '비고',
      note: '참고',
      observation: '관찰'
    }
  }
}
