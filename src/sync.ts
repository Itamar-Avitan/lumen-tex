// SPDX-License-Identifier: MIT
// Portions derived from wooseungw/rich-tex-editor (MIT, © 2026 Seungwoo Woo); modified for Lumen TeX.

import { mergeText } from './merge'

/** Talks to Orca's custom-editor document API, merging outside disk/agent writes line by line. */
export function start() {
  const document = orca.document
  if (!document) {
    throw new Error('Lumen TeX runs as a custom editor')
  }
  return document.session<string>({ merge: mergeText, debounceMs: 250 })
}
