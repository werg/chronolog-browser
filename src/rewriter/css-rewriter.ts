// SPDX-License-Identifier: MIT
// CSS url(), @import and image-set() rewriting with comment and string awareness.
import { absoluteUrl } from './url.js'

export interface RewriteCssOptions {
  baseUrl?: string
}

const IDENT_CHAR = /[-_a-zA-Z0-9\\\u0080-\uffff]/

function unescapeCss(value: string): string {
  return value.replace(/\\(?:([0-9a-fA-F]{1,6})[ \t\n\f\r]?|(\r\n|[\n\f\r])|([\s\S]))/g, (_m, hex, newline, ch) => {
    if (hex) {
      const code = parseInt(hex, 16)
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '\ufffd'
    }
    return newline ? '' : ch
  })
}

function quoteCss(value: string): string {
  return `"${value.replace(/["\\]/g, '\\$&').replace(/[\n\r\f]/g, c => `\\${c.charCodeAt(0).toString(16)} `)}"`
}

/** End index (exclusive) of the string starting at `pos`; unterminated strings stop at the newline. */
function stringEnd(css: string, pos: number): { end: number; closed: boolean } {
  const quote = css[pos]
  let i = pos + 1
  while (i < css.length) {
    const c = css[i]
    if (c === '\\') i += 2
    else if (c === quote) return { end: i + 1, closed: true }
    else if (c === '\n' || c === '\r' || c === '\f') return { end: i, closed: false }
    else i++
  }
  return { end: css.length, closed: false }
}

function skipSpace(css: string, pos: number, drop?: (start: number, end: number) => void): number {
  for (;;) {
    if (/\s/.test(css[pos] ?? '')) pos++
    else if (css.startsWith('/*', pos)) {
      const close = css.indexOf('*/', pos + 2)
      const end = close === -1 ? css.length : close + 2
      drop?.(pos, end)
      pos = end
    } else return pos
  }
}

export function rewriteCss(css: string, { baseUrl = 'https://example.invalid/' }: RewriteCssOptions = {}): string {
  if (typeof css !== 'string' || !css) return css
  const out: string[] = []
  let copied = 0
  const replace = (start: number, end: number, raw: string, wrap: (quoted: string) => string): void => {
    const url = unescapeCss(raw)
    const next = absoluteUrl(url, baseUrl)
    if (next === url) return
    out.push(css.slice(copied, start), wrap(quoteCss(next)))
    copied = end
  }
  const drop = (start: number, end: number): void => {
    out.push(css.slice(copied, start))
    copied = end
  }

  // One entry per open parenthesis; true where bare strings are image URLs
  const parens: boolean[] = []
  let importPending = false
  let i = 0
  while (i < css.length) {
    const c = css[i]
    if (c === '/' && css[i + 1] === '*') {
      const close = css.indexOf('*/', i + 2)
      const end = close === -1 ? css.length : close + 2
      drop(i, end)
      i = end
    } else if (c === '"' || c === "'") {
      const { end, closed } = stringEnd(css, i)
      if (closed && (importPending || parens[parens.length - 1])) {
        replace(i, end, css.slice(i + 1, end - 1), q => (importPending ? `url(${q})` : q))
      }
      importPending = false
      i = end
    } else if (c === '\\') {
      i += 2
    } else if (c === '@' && /^@import(?![-\w])/i.test(css.slice(i, i + 8))) {
      i = skipSpace(css, i + 7, drop)
      importPending = true
    } else if ((c === 'u' || c === 'U') && css.slice(i, i + 4).toLowerCase() === 'url(' && !IDENT_CHAR.test(css[i - 1] ?? '')) {
      let p = i + 4
      while (/\s/.test(css[p] ?? '')) p++
      if (css[p] === '"' || css[p] === "'") {
        const { end, closed } = stringEnd(css, p)
        if (closed) replace(p, end, css.slice(p + 1, end - 1), q => q)
        parens.push(false)
        i = end
      } else {
        let q = p
        while (q < css.length && css[q] !== ')') q += css[q] === '\\' ? 2 : 1
        const raw = css.slice(p, q).trimEnd()
        if (q < css.length && raw && !/[\s"'(]/.test(raw.replace(/\\[\s\S]/g, ''))) {
          replace(i, q + 1, raw, quoted => `url(${quoted})`)
        }
        i = q + 1
      }
      importPending = false
    } else if (c === '(') {
      parens.push(/image-set$/i.test(css.slice(Math.max(0, i - 9), i)))
      i++
    } else if (c === ')') {
      parens.pop()
      i++
    } else {
      if (!/\s/.test(c)) importPending = false
      i++
    }
  }
  if (!out.length) return css
  out.push(css.slice(copied))
  return out.join('')
}
