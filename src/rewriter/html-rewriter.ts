// SPDX-License-Identifier: MIT
// Prepares a site's HTML to run in the sandboxed page, driven by a small tokenizer: only real start tags
// and the bodies of <script> and <style> are ever modified.
import { rewriteCss } from './css-rewriter.js'
import { rewriteJs, rewriteJsDetailed } from './js-rewriter.js'
import { absoluteUrl } from './url.js'
import { CRUFT_CSS, isCruftInline, isCruftMarkup, isCruftPixel, isCruftUrl, relaxWallFlags } from './ux.js'

export interface HtmlNeed {
  url: string
  kind: 'script' | 'module' | 'style'
}

export interface RewrittenHtml {
  html: string
  /** What the document's own URLs resolve against (its address, or its <base>). */
  baseUrl: string
  /** Loaded before the document runs. The markup names them `cbres:<index>:`. */
  needs: HtmlNeed[]
  /** Static imports of inline modules. */
  imports: string[]
  importMap: Record<string, string>
}

export interface RewriteHtmlOptions {
  /**
   * True for a document the companion prepares: scripts and styles become `cbres:` slots.
   * False for markup written later by the page: those addresses stay absolute, and the
   * runtime swaps in copies it already holds.
   */
  embed?: boolean
  /**
   * Companion-only: pretty-print inline scripts before the offset rewriter runs.
   * The page runtime leaves this unset, so Babel stays out of the browser bundle.
   */
  unminify?: (code: string) => string
  /** The shared document, when it differs from the address relative URLs resolve against. */
  pageUrl?: string
  /**
   * True when the HTML is the settled DOM: scripts stay in place but do not run until the
   * runtime hooks them into that DOM.
   */
  holdScripts?: boolean
}

interface Context {
  baseUrl: string
  /** The document being shared, so a site keeps its own scripts. */
  pageUrl: string
  needs: HtmlNeed[]
  imports: string[]
  importMap: Record<string, string>
  embed: boolean
  unminify?: (code: string) => string
  holdScripts: boolean
}

interface Attr {
  name: string
  /** Offset of the whitespace preceding the name */
  start: number
  nameStart: number
  end: number
  value: string | null
}

interface Tag {
  name: string
  start: number
  end: number
  attrs: Attr[]
  /** Raw text content, for elements whose content is not markup */
  body: { start: number; end: number } | null
  /** End of the whole element, including its closing tag when it has one. */
  outerEnd: number
}

const RAW_TEXT = new Set(['script', 'style', 'textarea', 'title', 'xmp', 'iframe', 'noembed', 'noframes', 'noscript'])
const SPACE = /[\t\n\f\r ]/

const VOID = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr'])

function tokenize(html: string): { tags: Tag[] } {
  const tags: Tag[] = []
  const closes: Array<{ name: string; end: number }> = []
  let i = 0
  const n = html.length
  const skipPast = (needle: string, from: number): number => {
    const at = html.indexOf(needle, from)
    return at === -1 ? n : at + needle.length
  }

  while ((i = html.indexOf('<', i)) !== -1) {
    if (html.startsWith('<!--', i)) {
      i = skipPast('-->', i + 2)
      continue
    }
    const next = html[i + 1] ?? ''
    if (next === '!' || next === '?' || (next === '/' && !/[a-z]/i.test(html[i + 2] ?? ''))) {
      const end = skipPast('>', i + 1)
      i = end
      continue
    }
    const closing = next === '/'
    let p = i + (closing ? 2 : 1)
    if (!/[a-z]/i.test(html[p] ?? '')) {
      i++
      continue
    }
    const nameFrom = p
    while (p < n && !SPACE.test(html[p]) && html[p] !== '/' && html[p] !== '>') p++
    const name = html.slice(nameFrom, p).toLowerCase()

    const attrs: Attr[] = []
    let closed = false
    while (p < n) {
      const start = p
      while (p < n && (SPACE.test(html[p]) || html[p] === '/')) p++
      if (html[p] === '>') {
        closed = true
        p++
        break
      }
      if (p >= n) break
      const attrFrom = p
      p++
      while (p < n && !SPACE.test(html[p]) && html[p] !== '/' && html[p] !== '>' && html[p] !== '=') p++
      const attrName = html.slice(attrFrom, p).toLowerCase()
      let end = p
      let value: string | null = null
      let q = p
      while (q < n && SPACE.test(html[q])) q++
      if (html[q] === '=') {
        q++
        while (q < n && SPACE.test(html[q])) q++
        const quote = html[q]
        if (quote === '"' || quote === "'") {
          const close = html.indexOf(quote, q + 1)
          if (close === -1) {
            p = n
            break
          }
          value = html.slice(q + 1, close)
          end = close + 1
        } else {
          let e = q
          while (e < n && !SPACE.test(html[e]) && html[e] !== '>') e++
          value = html.slice(q, e)
          end = e
        }
        p = end
      }
      attrs.push({ name: attrName, start, nameStart: attrFrom, end, value: value === null ? null : decodeEntities(value) })
    }
    // A tag cut off by end of input is dropped by browsers too
    if (!closed) break
    i = p
    if (closing) {
      closes.push({ name, end: p })
      continue
    }

    const tag: Tag = { name, start: nameFrom - 1, end: p, attrs, body: null, outerEnd: p }
    tags.push(tag)
    if (name === 'plaintext') break
    if (RAW_TEXT.has(name)) {
      const re = new RegExp(`</${name}(?=[\\t\\n\\f\\r />])`, 'ig')
      re.lastIndex = p
      const found = re.exec(html)
      const bodyEnd = found ? found.index : n
      tag.body = { start: p, end: bodyEnd }
      let outer = bodyEnd
      if (html.startsWith('</', bodyEnd)) {
        const gt = html.indexOf('>', bodyEnd)
        outer = gt === -1 ? n : gt + 1
      }
      tag.outerEnd = outer
      i = outer
    }
  }
  assignOuterEnds(html, tags, closes)
  return { tags }
}

/** Pair each ordinary element with its closing tag, so a banner can leave with its contents. */
function assignOuterEnds(html: string, tags: Tag[], closes: Array<{ name: string; end: number }>): void {
  const stack: Tag[] = []
  let closeAt = 0
  for (const tag of tags) {
    while (closeAt < closes.length && closes[closeAt].end <= tag.start) {
      const close = closes[closeAt++]
      for (let s = stack.length - 1; s >= 0; s--) {
        if (stack[s].name !== close.name) continue
        stack[s].outerEnd = close.end
        stack.length = s
        break
      }
    }
    if (tag.body || VOID.has(tag.name) || html.slice(tag.start, tag.end).endsWith('/>')) continue
    stack.push(tag)
  }
  while (closeAt < closes.length) {
    const close = closes[closeAt++]
    for (let s = stack.length - 1; s >= 0; s--) {
      if (stack[s].name !== close.name) continue
      stack[s].outerEnd = close.end
      stack.length = s
      break
    }
  }
}

const NAMED: Readonly<Record<string, string>> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: '\u00a0', colon: ':', sol: '/', quest: '?',
  equals: '=', num: '#', percnt: '%', lpar: '(', rpar: ')', period: '.', comma: ',', semi: ';',
  Tab: '\t', NewLine: '\n', copy: '\u00a9', reg: '\u00ae',
}

function decodeEntities(value: string): string {
  if (!value.includes('&')) return value
  return value.replace(
    /&(?:#[xX]([0-9a-fA-F]+);?|#(\d+);?|([a-zA-Z][a-zA-Z0-9]*);|(amp|lt|gt|quot)(?![=a-zA-Z0-9]))/g,
    (match, hex: string, dec: string, named: string, legacy: string) => {
      if (hex || dec) {
        const code = parseInt(hex || dec, hex ? 16 : 10)
        return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '\ufffd'
      }
      const name = named || legacy
      return Object.hasOwn(NAMED, name) ? NAMED[name] : match
    }
  )
}

function escapeAttr(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

function rewriteSrcset(value: string, baseUrl: string): string {
  const candidates: string[] = []
  let changed = false
  let i = 0
  while (i < value.length) {
    while (i < value.length && /[\s,]/.test(value[i])) i++
    if (i >= value.length) break
    let e = i
    while (e < value.length && !/\s/.test(value[e])) e++
    let url = value.slice(i, e)
    let descriptor = ''
    if (url.endsWith(',')) {
      url = url.replace(/,+$/, '')
    } else {
      let depth = 0
      let d = e
      while (d < value.length && (value[d] !== ',' || depth > 0)) {
        if (value[d] === '(') depth++
        else if (value[d] === ')') depth--
        d++
      }
      descriptor = value.slice(e, d).trim()
      e = d
    }
    i = e
    const next = absoluteUrl(url, baseUrl)
    if (next !== url) changed = true
    candidates.push(descriptor ? `${next} ${descriptor}` : next)
  }
  return changed ? candidates.join(', ') : value
}

function rewriteHandler(code: string, baseUrl: string): string {
  return rewriteJs(code, { baseUrl })
}

function rewriteUrlValue(value: string, baseUrl: string): string {
  // Browsers ignore tabs and newlines inside a URL, and leading control characters
  const compact = value.replace(/[\t\n\r]/g, '').replace(/^[\u0000-\u0020]+/, '')
  if (/^javascript:/i.test(compact)) {
    const source = compact.slice('javascript:'.length)
    let decoded = source
    try {
      decoded = decodeURIComponent(source)
    } catch {}
    const next = rewriteHandler(decoded, baseUrl)
    return next === decoded ? value : `javascript:${next.replace(/%/g, '%25')}`
  }
  return absoluteUrl(value, baseUrl)
}

const URL_ATTRS = new Set(['href', 'src', 'action', 'formaction', 'poster', 'xlink:href', 'background'])
const STRIPPED_ATTRS = new Set(['integrity', 'nonce', 'crossorigin', 'ping'])
/** Hints that would only make the sandbox refuse a download, and icons nobody sees. */
const DROPPED_LINKS = /(?:^|\s)(?:preload|prefetch|modulepreload|preconnect|dns-prefetch|prerender|icon|apple-touch-icon|manifest)(?:\s|$)/i

function attrValue(tag: Tag, name: string): string | null {
  return tag.attrs.find(a => a.name === name)?.value ?? null
}

const scriptType = (tag: Tag): 'script' | 'module' | null => {
  // Modern copies ignore these, and sharing them would only cost every other person the download.
  if (tag.attrs.some(a => a.name === 'nomodule')) return null
  const type = (attrValue(tag, 'type') ?? '').trim().toLowerCase()
  if (type === 'module') return 'module'
  return !type || type.includes('javascript') || type.includes('ecmascript') ? 'script' : null
}

/** Scripts, frames and pixels that are not the page's own UX. */
function cruftElement(html: string, tag: Tag, context: Context): boolean {
  const { baseUrl, pageUrl } = context
  if (tag.name === 'script') {
    if (tag.attrs.some(a => a.name === 'nomodule')) return true
    const src = attrValue(tag, 'src')
    if (src !== null) return isCruftUrl(absoluteUrl(src, baseUrl), pageUrl)
    const gdprSrc = attrValue(tag, 'data-gdpr-src') ?? attrValue(tag, 'data-gdpr-no-consent-src')
    const purposes = attrValue(tag, 'data-gdpr-purposes') ?? ''
    if (gdprSrc !== null || tag.attrs.some(a => a.name === 'data-gdpr-inline' || a.name === 'data-gdpr-purposes')) {
      // Social embeds can wait on consent; ads, analytics and surveys cannot.
      if (/\bmediaPlatforms\b/i.test(purposes)) return gdprSrc !== null && isCruftUrl(absoluteUrl(gdprSrc, baseUrl), pageUrl)
      return true
    }
    if (!scriptType(tag) || !tag.body) return false
    return isCruftInline(html.slice(tag.body.start, tag.body.end), pageUrl)
  }
  if (tag.name === 'noscript' && tag.body) {
    const body = html.slice(tag.body.start, tag.body.end)
    return /googletagmanager\.com|google-analytics\.com|facebook\.com\/tr/i.test(body)
  }
  if (tag.name === 'iframe') {
    const src = attrValue(tag, 'src')
    return src !== null && isCruftUrl(absoluteUrl(src, baseUrl), pageUrl)
  }
  if (tag.name === 'img' || tag.name === 'image') {
    const src = attrValue(tag, 'src')
    return src !== null && isCruftPixel(absoluteUrl(src, baseUrl), pageUrl)
  }
  if (tag.name === 'link') {
    const href = attrValue(tag, 'href')
    return href !== null && isCruftUrl(absoluteUrl(href, baseUrl), pageUrl)
  }
  return isCruftMarkup(tag.name, name => attrValue(tag, name))
}

function withCoreCss(html: string): string {
  if (html.includes('data-cb-core')) return html
  const style = `<style data-cb-core>${CRUFT_CSS}</style>`
  const head = /<head\b[^>]*>/i.exec(html)
  if (head) return html.slice(0, head.index + head[0].length) + style + html.slice(head.index + head[0].length)
  return style + html
}

function need(context: Context, url: string, kind: HtmlNeed['kind']): string {
  let index = context.needs.findIndex(n => n.url === url && n.kind === kind)
  if (index === -1) index = context.needs.push({ url, kind }) - 1
  return `cbres:${index}:`
}

/** Returns the rewritten start tag, or null when nothing in it changes. */
function rewriteTag(html: string, tag: Tag, context: Context): string | null {
  const { baseUrl } = context
  const httpEquiv = tag.name === 'meta' ? (attrValue(tag, 'http-equiv') ?? '').trim().toLowerCase() : ''
  if (httpEquiv.startsWith('content-security-policy')) return ''
  if (tag.name === 'base') {
    const target = attrValue(tag, 'target')
    return target === null ? '' : `<base target="${escapeAttr(target)}">`
  }
  const rel = tag.name === 'link' ? attrValue(tag, 'rel') ?? '' : ''
  if (DROPPED_LINKS.test(rel)) return ''

  const out: string[] = []
  let copied = tag.start
  const edit = (start: number, end: number, text: string): void => {
    out.push(html.slice(copied, start), text)
    copied = end
  }

  const seen = new Set<string>()
  for (const attr of tag.attrs) {
    // Only the first occurrence of a duplicated attribute counts
    if (seen.has(attr.name)) continue
    seen.add(attr.name)
    const { name, value } = attr
    if (STRIPPED_ATTRS.has(name)) {
      edit(attr.start, attr.end, '')
      continue
    }
    if (value === null) continue
    let next = value
    let as = html.slice(attr.nameStart, attr.nameStart + name.length)
    if (context.holdScripts && tag.name === 'script' && name === 'type' && scriptType(tag)) {
      edit(attr.nameStart, attr.end, `type="${scriptType(tag) === 'module' ? 'application/cb-module' : 'application/cb-script'}"`)
      continue
    }
    const kind = name === 'src' && tag.name === 'script' ? scriptType(tag)
      : name === 'href' && /(?:^|\s)stylesheet(?:\s|$)/i.test(rel) ? 'style' : null
    if (kind) {
      const url = absoluteUrl(value, baseUrl)
      if (/^https?:/i.test(url)) {
        if (context.embed) edit(attr.nameStart, attr.end, `${name}="${need(context, url, kind)}" data-cb-url="${escapeAttr(url)}"`)
        else edit(attr.nameStart, attr.end, `${name}="${escapeAttr(url)}" data-cb-url="${escapeAttr(url)}"`)
        continue
      }
    }
    if (tag.name === 'iframe' && (name === 'src' || name === 'srcdoc')) {
      // The page's runtime opens embedded documents itself.
      as = `data-cb-${name}`
      if (name === 'src') next = absoluteUrl(value, baseUrl)
      edit(attr.nameStart, attr.end, `${as}="${escapeAttr(next)}"`)
      continue
    }
    if (URL_ATTRS.has(name) || (name === 'data' && tag.name === 'object')) next = rewriteUrlValue(value, baseUrl)
    else if (name === 'srcset' || name === 'imagesrcset') next = rewriteSrcset(value, baseUrl)
    else if (name === 'style') next = rewriteCss(value, { baseUrl })
    else if (name.startsWith('on')) next = rewriteHandler(value, baseUrl)
    else if (name === 'http-equiv' && httpEquiv === 'refresh') as = 'data-cb-refresh'
    if (next !== value || as === 'data-cb-refresh') edit(attr.nameStart, attr.end, `${as}="${escapeAttr(next)}"`)
  }
  if (context.holdScripts && tag.name === 'script' && scriptType(tag) && !tag.attrs.some(a => a.name === 'type')) {
    const type = scriptType(tag) === 'module' ? 'application/cb-module' : 'application/cb-script'
    out.push(html.slice(copied, tag.end - 1), ` type="${type}"`, html.slice(tag.end - 1, tag.end))
    copied = tag.end
  }
  if (!out.length) return null
  out.push(html.slice(copied, tag.end))
  return out.join('')
}

function rewriteBody(tag: Tag, body: string, context: Context): string {
  const { baseUrl } = context
  if (tag.name === 'style') return rewriteCss(body, { baseUrl })
  if (tag.name !== 'script' || attrValue(tag, 'src') !== null || !body.trim()) return body
  const type = (attrValue(tag, 'type') ?? '').trim().toLowerCase()
  if (type === 'importmap') {
    try {
      const { imports = {} } = JSON.parse(body) as { imports?: Record<string, string> }
      for (const [name, target] of Object.entries(imports)) context.importMap[name] = absoluteUrl(target, baseUrl)
    } catch { /* a broken map maps nothing */ }
    return '{}'
  }
  const kind = scriptType(tag)
  if (!kind) return body
  const source = context.unminify ? context.unminify(body) : body
  const { code, imports } = rewriteJsDetailed(source, { baseUrl, isModule: kind === 'module' })
  context.imports.push(...imports)
  return code
}

export function rewriteHtml(html: string, url: string, { embed = true, unminify, pageUrl, holdScripts = false }: RewriteHtmlOptions = {}): RewrittenHtml {
  const { tags } = tokenize(html)
  let baseUrl = url
  const base = tags.find(t => t.name === 'base' && attrValue(t, 'href') !== null)
  if (base) {
    try {
      baseUrl = new URL(attrValue(base, 'href')!.trim(), url).href
    } catch { /* ignored, as browsers do */ }
  }
  const context: Context = { baseUrl, pageUrl: pageUrl ?? url, needs: [], imports: [], importMap: {}, embed, unminify, holdScripts }
  const out: string[] = []
  let copied = 0
  let skipUntil = 0
  const edit = (start: number, end: number, text: string): void => {
    out.push(html.slice(copied, start), text)
    copied = end
  }
  for (const tag of tags) {
    if (tag.start < skipUntil) continue
    if (cruftElement(html, tag, context)) {
      const end = tag.outerEnd > tag.end || VOID.has(tag.name) || html.slice(tag.start, tag.end).endsWith('/>') ? tag.outerEnd : tag.end
      edit(tag.start, end, '')
      skipUntil = end
      continue
    }
    const start = rewriteTag(html, tag, context)
    if (start !== null) edit(tag.start, tag.end, start)
    if (tag.body) {
      const body = html.slice(tag.body.start, tag.body.end)
      const next = rewriteBody(tag, body, context)
      if (next !== body) edit(tag.body.start, tag.body.end, next)
    }
  }
  out.push(html.slice(copied))
  return { html: relaxWallFlags(withCoreCss(out.join(''))), ...context }
}
