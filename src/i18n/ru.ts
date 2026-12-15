// SPDX-License-Identifier: MIT
// Portions derived from wooseungw/rich-tex-editor (MIT, © 2026 Seungwoo Woo); modified for Lumen TeX.

import type { Translation } from './en'

/** Russian (русский) — document terms for `\babel`/`\polyglossia` Visual-mode rendering. */
export const ru: Translation = {
  doc: {
    figure: 'Рис.',
    table: 'Таблица',
    algorithm: 'Алгоритм',
    listing: 'Листинг',
    equation: 'Уравнение',
    section: 'Раздел',
    paragraph: 'Абзац',
    item: 'Пункт',
    footnote: 'Сноска',
    part: 'Часть',
    chapter: 'Глава',
    appendix: 'Приложение',
    proof: 'Доказательство',
    abstract: 'Аннотация',
    references: 'Список литературы',
    bibliography: 'Литература',
    contents: 'Содержание',
    numbered: '{name} {n}',
    partHeading: '{name} {n}',
    chapterHeading: '{name} {n}',
    appendixHeading: '{name} {n}',
    theorems: {
      theorem: 'Теорема',
      lemma: 'Лемма',
      proposition: 'Предложение',
      corollary: 'Следствие',
      conjecture: 'Гипотеза',
      claim: 'Утверждение',
      fact: 'Факт',
      definition: 'Определение',
      example: 'Пример',
      exercise: 'Упражнение',
      problem: 'Задача',
      assumption: 'Предположение',
      axiom: 'Аксиома',
      hypothesis: 'Гипотеза',
      question: 'Вопрос',
      notation: 'Обозначение',
      remark: 'Замечание',
      note: 'Примечание',
      observation: 'Наблюдение'
    }
  }
}
