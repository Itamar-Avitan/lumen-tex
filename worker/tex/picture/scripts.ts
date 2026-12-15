// SPDX-License-Identifier: MIT
// Portions derived from wooseungw/rich-tex-editor (MIT, © 2026 Seungwoo Woo); modified for Lumen TeX.
export interface ScriptSupport {
  name: string
  test: RegExp
  engine: 'pdflatex' | 'xelatex'
  lines: string[]
  needs: string[]
  group?: 'cjk' | 'font'
}

export const SCRIPTS: readonly ScriptSupport[] = [
  {
    name: 'Korean',
    test: /[ᄀ-ᇿ㄰-㆏가-힯]/,
    engine: 'pdflatex',
    lines: ['\\usepackage{kotex}'],
    needs: ['kotex.sty'],
    group: 'cjk'
  },
  {
    name: 'Japanese',
    test: /[぀-ヿㇰ-ㇿ]/,
    engine: 'xelatex',
    lines: ['\\usepackage{xeCJK}', '\\setCJKmainfont{HaranoAjiMincho-Regular.otf}', '\\setCJKsansfont{HaranoAjiGothic-Regular.otf}'],
    needs: ['xeCJK.sty', 'HaranoAjiMincho-Regular.otf', 'HaranoAjiGothic-Regular.otf'],
    group: 'cjk'
  },
  {
    name: 'Chinese',
    test: /[㐀-䶿一-鿿豈-﫿]/,
    engine: 'xelatex',
    lines: ['\\usepackage{xeCJK}', '\\setCJKmainfont{FandolSong-Regular.otf}', '\\setCJKsansfont{FandolHei-Regular.otf}'],
    needs: ['xeCJK.sty', 'FandolSong-Regular.otf', 'FandolHei-Regular.otf'],
    group: 'cjk'
  },
  {
    name: 'Arabic',
    test: /[؀-ۿݐ-ݿࢠ-ࣿﭐ-﷿ﹰ-﻿]/,
    engine: 'xelatex',
    lines: ['\\usepackage{fontspec}', '\\setmainfont{Amiri-Regular.ttf}[Script=Arabic,BoldFont=Amiri-Bold.ttf]'],
    needs: ['fontspec.sty', 'Amiri-Regular.ttf'],
    group: 'font'
  },
  {
    name: 'Hebrew, Indic, Thai and other scripts',
    test: /[԰-׿ऀ-෿฀-໿Ⴀ-ჿሀ-᎟]/,
    engine: 'xelatex',
    lines: ['\\usepackage{fontspec}', '\\setmainfont{FreeSerif.otf}[BoldFont=FreeSerifBold.otf,ItalicFont=FreeSerifItalic.otf]'],
    needs: ['fontspec.sty', 'FreeSerif.otf'],
    group: 'font'
  },
  {
    name: 'Cyrillic and Greek',
    test: /[Ͱ-Ͽἀ-῿Ѐ-ԯ]/,
    engine: 'xelatex',
    lines: ['\\usepackage{fontspec}', '\\setmainfont{cmunrm.otf}[BoldFont=cmunbx.otf,ItalicFont=cmunti.otf,BoldItalicFont=cmunbi.otf]'],
    needs: ['fontspec.sty', 'cmunrm.otf'],
    group: 'font'
  }
]

export interface ScriptSetup {
  engine: 'pdflatex' | 'xelatex'
  lines: string[]
  names: string[]
}

export function scriptSetup(text: string, installed: (file: string) => boolean, table: readonly ScriptSupport[] = SCRIPTS): ScriptSetup {
  const lines: string[] = []
  const names: string[] = []
  const groups = new Set<string>()
  let engine: ScriptSetup['engine'] = 'pdflatex'
  for (const script of table) {
    if (!script.test.test(text)) continue
    if (script.group && groups.has(script.group)) continue
    if (!script.needs.every(installed)) continue
    if (script.group) groups.add(script.group)
    for (const line of script.lines) if (!lines.includes(line)) lines.push(line)
    names.push(script.name)
    if (script.engine === 'xelatex') engine = 'xelatex'
  }
  return { engine, lines, names }
}

export const scriptFiles = (table: readonly ScriptSupport[] = SCRIPTS) => [...new Set(table.flatMap((s) => s.needs))]
