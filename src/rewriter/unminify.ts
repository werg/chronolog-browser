// SPDX-License-Identifier: MIT
// Readable shared scripts, using SourceMedic's js-ast unminify modes.
// Node only: Babel must not enter the page runtime bundle.
import { unminifyJs as unminify } from '@vitamin-browser/js-ast'

/**
 * Readable form of shipped JavaScript. Identifiable stringified functions stay as shipped;
 * unknown `toString` receivers do not keep a whole bundle minified. Unparseable input comes
 * back as it arrived.
 */
export function unminifyJs(code: string): string {
  if (typeof code !== 'string' || !code.trim()) return code
  try {
    const result = unminify(code, { mode: 'hold' })
    return result.ok ? result.code : code
  } catch {
    return code
  }
}
