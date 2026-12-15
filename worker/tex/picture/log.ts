// SPDX-License-Identifier: MIT
// Portions derived from wooseungw/rich-tex-editor (MIT, © 2026 Seungwoo Woo); modified for Lumen TeX.
export interface TexError {
  message: string
  file: string | null
  line: number | null
  context: string
  missing: string | null
  afterBegin: boolean
}

export interface LogSummary {
  error: TexError | null
  errors: TexError[]
  boxes: Array<{ width: number; height: number; depth: number }>
  fontSize: number | null
}

const MAX_ERRORS = 100
const FILE_LINE = /^(?:\.\/|\.\\)?(.+?\.(?:tex|sty|cls|cfg|def|clo|ltx|dtx|code\.tex|tikz|pgf)):(\d+): (.*)$/

function missingFile(message: string): string | null {
  const latex = /File `([^']+)' not found/.exec(message)
  if (latex) return latex[1]
  const tex = /I can't find file `([^']+)'/.exec(message)
  if (tex) return tex[1]
  const table = /[Cc]ould not read table file '([^']+)'/.exec(message)
  if (table) return table[1]
  return null
}

export function parseLog(log: string): LogSummary {
  const lines = log.split(/\r?\n/)
  const boxes: LogSummary['boxes'] = []
  const errors: TexError[] = []
  let fontSize: number | null = null
  let begun = false
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    const box = /^RTE-BOX:([\d.]+)pt:([\d.]+)pt:(-?[\d.]+)pt/.exec(line)
    if (box) {
      boxes.push({ width: Number(box[1]), height: Number(box[2]), depth: Number(box[3]) })
      continue
    }
    const size = /^RTE-FONTSIZE:([\d.]+)/.exec(line)
    if (size) {
      fontSize = Number(size[1])
      begun = true
      continue
    }
    if (errors.length >= MAX_ERRORS) continue
    const located = FILE_LINE.exec(line)
    const bang = line.startsWith('! ') ? line.slice(2) : null
    if (!located && bang === null) continue
    let message = located ? located[3] : (bang as string)
    let j = i + 1
    while (j < lines.length && lines[j] !== '' && !/^l\.\d+/.test(lines[j]) && !lines[j].startsWith('! ') && !FILE_LINE.test(lines[j]) && j - i < 6) {
      if (/^(?:See the|Type {2}H|You're in trouble|\(|\[|<|RTE-)/.test(lines[j])) break
      message += ` ${lines[j].trim()}`
      j++
    }
    let lineNo = located ? Number(located[2]) : null
    let context = ''
    for (let k = i + 1; k < Math.min(lines.length, i + 14); k++) {
      if (FILE_LINE.test(lines[k]) || lines[k].startsWith('! ')) break
      const at = /^l\.(\d+) ?(.*)$/.exec(lines[k])
      if (at) {
        lineNo ??= Number(at[1])
        const prefix = lines[k].length - at[2].length
        const rest = lines[k + 1] ?? ''
        const indent = rest.length - rest.trimStart().length
        const second = rest.trim() && indent >= prefix ? rest.slice(prefix) : ''
        context = second ? `${at[2]}\n${second}` : at[2].trim()
        break
      }
    }
    message = message.replace(/\s+/g, ' ').trim()
    errors.push({
      message,
      file: located ? located[1].replace(/^.*[\\/]/, '') : null,
      line: lineNo,
      context: context.slice(0, 240),
      missing: missingFile(message),
      afterBegin: begun
    })
    i = j - 1
  }
  return { error: errors[0] ?? null, errors, boxes, fontSize }
}

export function recordedInputs(fls: string): string[] {
  const out = new Set<string>()
  let pwd = ''
  for (const line of fls.split(/\r?\n/)) {
    if (line.startsWith('PWD ')) pwd = line.slice(4)
    else if (line.startsWith('INPUT ')) out.add(line.slice(6))
  }
  return [...out].map((p) => (p.startsWith('/') || /^[A-Za-z]:[\\/]/.test(p) || !pwd ? p : `${pwd}/${p}`))
}
