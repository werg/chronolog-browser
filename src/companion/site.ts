// SPDX-License-Identifier: MIT
// Turns a site's documents, scripts and styles into what the sandboxed page can run, once for everyone.
import { createHash } from 'node:crypto'
import { gzipSync } from 'node:zlib'
import type { DocumentHead, Need } from '../types.js'
import { changesOf, type Changes } from '../shared/changes.js'
import type { RewriteService } from '../rewriter/rewrite-service.js'
import { rewriteCss } from '../rewriter/css-rewriter.js'
import { rewriteHtml } from '../rewriter/html-rewriter.js'
import { isCruftUrl } from '../rewriter/ux.js'
import type { FrameShot } from './browser.js'

let cachedUnminify: ((code: string) => string) | null = null
async function loadUnminify(): Promise<(code: string) => string> {
  if (cachedUnminify) return cachedUnminify
  try {
    const mod = await import('../rewriter/unminify.js')
    return cachedUnminify = mod.unminifyJs
  } catch {
    return cachedUnminify = (code: string) => code
  }
}
import { EMPTY_STORAGE, type Fetcher, type PageRequest, type SiteResponse } from './fetcher.js'
import type { Filters, Heard, Hook, Source } from './filters.js'

export interface Blob_ { hash: string; type: string; bytes: Uint8Array; gz: boolean; /** Unpacked size. */ size: number; /** How others can get it without the hoster. */ open?: Open }
/** `size`: of the file at `url`. `changes`: what makes this of it, packed. */
export interface Open { url: string; sure: boolean; size: number; changes?: Uint8Array }
export interface Asset { blob: Blob_ | null; status: number; imports: string[]; workerScripts?: string[] }
export type AssetKind = 'raw' | 'font' | 'script' | 'module' | 'style'

const MAX_CACHE_BYTES = 256 * 1024 * 1024
const MAX_LOADED_BYTES = 64 * 1024 * 1024
const MAX_FRAMED = 32
const MAX_MODULES = 3000
const MAX_CSS_DEPTH = 5
const TEXT_RE = /^(?:text\/|application\/(?:[\w.+-]*json|[\w.+-]*javascript|[\w.+-]*xml|wasm)|image\/svg|font\/(?:ttf|otf))/i

/** The same for everyone who asks, as far as one can tell. */
const MEDIA_RE = /^(?:image|font|audio|video)\/|^application\/(?:octet-stream|(?:x-)?font|vnd\.ms-fontobject)/i
const isLasting = (control = ''): boolean => !/no-store|no-cache/i.test(control) && (/immutable/i.test(control) || Number(/max-age=(\d+)/i.exec(control)?.[1] ?? 0) >= 600)
/** Less than this is sent sooner than looked for. */
const MIN_SAVED_BYTES = 3_000

/** A file that came from the site and is passed on as it is. */
export function packFile({ bytes, headers, url, open }: SiteResponse, type: string): Blob_ {
  const blob = pack(bytes, type)
  const fixed = MEDIA_RE.test(headers['content-type'] ?? '') || isLasting(headers['cache-control'])
  return open && fixed && blob.bytes.length - url.length >= MIN_SAVED_BYTES ? { ...blob, open: { url, sure: open === 'sure', size: bytes.length } } : blob
}

/** One that was rewritten. */
function packRewritten(text: string, type: string, { bytes, url, open }: SiteResponse, changes: Changes | null | undefined): Blob_ {
  const blob = pack(Buffer.from(text), type)
  if (!open || !changes) return blob
  const packed = new Uint8Array(gzipSync(JSON.stringify(changes), { level: 7 }))
  return blob.bytes.length - packed.length - url.length >= MIN_SAVED_BYTES ? { ...blob, open: { url, sure: open === 'sure', size: bytes.length, changes: packed } } : blob
}

/** The name is that of the type and the contents: a member's tab checks it (`client/direct.ts`). */
export function pack(bytes: Uint8Array, type: string): Blob_ {
  const hash = createHash('sha256').update(type).update('\0').update(bytes).digest('base64url').slice(0, 22)
  const small = bytes.length > 300 && TEXT_RE.test(type) ? gzipSync(bytes, { level: 7 }) : null
  return small && small.length < bytes.length * 0.95
    ? { hash, type, bytes: new Uint8Array(small), gz: true, size: bytes.length }
    : { hash, type, bytes, gz: false, size: bytes.length }
}

function decodeText({ bytes, headers }: SiteResponse, sniffHtml = false): string {
  let label = /charset=["']?([\w-]+)/i.exec(headers['content-type'] ?? '')?.[1]
  if (!label && sniffHtml) label = /<meta[^>]+charset=["']?([\w-]+)/i.exec(Buffer.from(bytes.subarray(0, 2048)).toString('latin1'))?.[1]
  // Browsers hand out text they already turned into UTF-8, whatever the site calls it.
  if (label && !/^utf-?8$/i.test(label) && bytes.some(b => b > 127)) {
    try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes) } catch { /* as the site calls it, then */ }
  }
  try {
    return new TextDecoder(label ?? 'utf-8').decode(bytes)
  } catch {
    return new TextDecoder().decode(bytes)
  }
}

const escapeHtml = (s: string): string => s.replace(/[&<>"]/g, c => `&#${c.charCodeAt(0)};`)
const SCRIPTISH = /['"]([^'"\s]+\.m?js(?:\?[^'"]*)?)['"]/gi
const DIRISH = /['"]((?:https?:\/\/[^'"]+|\/)[^'"]*\/)['"]/gi
const MAX_PREFETCH = 40

/** Script addresses a page may write later with document.write, which cannot wait for a download. */
function writtenScripts(html: string, base: string, pageUrl = base): string[] {
  if (!/document\.write/.test(html)) return []
  const dirs = new Set<string>([base])
  for (const m of html.matchAll(DIRISH)) {
    try { dirs.add(new URL(m[1], base).href) } catch { /* ignored */ }
  }
  const found = new Set<string>()
  for (const m of html.matchAll(SCRIPTISH)) {
    for (const dir of dirs) {
      try {
        const url = new URL(m[1], dir).href
        if (/^https?:/i.test(url)) found.add(url)
      } catch { /* ignored */ }
    }
    if (found.size >= MAX_PREFETCH) break
  }
  return [...found].filter(url => !isCruftUrl(url, pageUrl)).slice(0, MAX_PREFETCH)
}
const errorPage = (title: string, detail: string): string =>
  `<!doctype html><title>${escapeHtml(title)}</title><body style="font:16px/1.5 system-ui;max-width:34em;margin:15vh auto;padding:0 20px"><h1 style="font-size:22px">${escapeHtml(title)}</h1><p>${escapeHtml(detail)}</p>`

const PROBLEMS: Record<string, string> = {
  'private-address': 'This address is on a private network. Start the companion with --allow-private-net to share it.',
  'no-such-site': 'There is no site at this address.', unreachable: 'The site did not answer.', 'too-slow': 'The site took too long to answer.',
  'hoster-said-no': 'The person sharing did not allow this.', 'read-only-sign-in': 'The person sharing allows only reading on this site.',
}

export class Site {
  private readonly assets = new Map<string, Promise<Asset>>()
  private cached = 0
  private compressImages = false

  constructor(private readonly fetcher: Fetcher, private readonly rewriter: RewriteService, private readonly readable = false, private readonly filters?: Filters) {}

  setCompressImages(on: boolean): void {
    if (this.compressImages === on) return
    this.compressImages = on
  }

  /** Files the last documents loaded, reused so copies do not ask the site again. */
  private readonly loaded = new Map<string, Source>()
  private loadedBytes = 0
  /** Embedded pages the hoster's browser already opened, reused so copies do not open them again. */
  private readonly framed = new Map<string, { html: string; settled?: string; sources?: Source[]; heard?: Heard[]; frames?: FrameShot[]; hooks?: Hook[] }>()

  private keep(url: string, file: Source): void {
    const clean = url.split('#')[0]
    const prev = this.loaded.get(clean)
    if (prev) {
      this.loadedBytes -= prev.bytes.length
      this.loaded.delete(clean)
    }
    this.loaded.set(clean, file)
    this.loadedBytes += file.bytes.length
    for (const [k, v] of this.loaded) {
      if (this.loadedBytes <= MAX_LOADED_BYTES) break
      this.loaded.delete(k)
      this.loadedBytes -= v.bytes.length
    }
  }

  private kept(url: string): Source | undefined {
    const clean = url.split('#')[0]
    const found = this.loaded.get(clean)
    if (found) {
      this.loaded.delete(clean)
      this.loaded.set(clean, found)
    }
    return found
  }

  private rememberFrame(url: string, entry: { html: string; settled?: string; sources?: Source[]; heard?: Heard[]; frames?: FrameShot[]; hooks?: Hook[] }): void {
    const clean = url.split('#')[0]
    this.framed.delete(clean)
    this.framed.set(clean, entry)
    while (this.framed.size > MAX_FRAMED) this.framed.delete(this.framed.keys().next().value!)
  }

  private remember(res: SiteResponse): void {
    for (const file of res.sources ?? []) {
      if (file.kind === 'document') {
        const html = decodeText({ status: 200, url: file.url, bytes: file.bytes, headers: { 'content-type': file.type } }, true)
        const clean = file.url.split('#')[0]
        const shot = { html, sources: res.sources, heard: res.heard, frames: res.frames, hooks: res.hooks }
        this.rememberFrame(clean, { ...this.framed.get(clean), ...shot })
      } else this.keep(file.url, file)
    }
    for (const frame of res.frames ?? []) {
      if (!frame.html) continue
      const clean = frame.url.split('#')[0]
      const had = this.framed.get(clean)
      this.rememberFrame(clean, { html: had?.html ?? frame.html, settled: frame.html, sources: res.sources, heard: res.heard, frames: res.frames, hooks: frame.hooks })
    }
  }

  /** A GET that is the same for everyone, prepared for its use. */
  asset(url: string, kind: AssetKind, from: string, bare = false): Promise<Asset> {
    const key = `${kind} ${bare ? 'bare ' : ''}${url}`
    const known = this.assets.get(key)
    if (known) {
      this.assets.delete(key)
      this.assets.set(key, known)
      return known
    }
    const made = this.make(url, kind, from, bare)
    this.assets.set(key, made)
    void made.then(({ blob }) => {
      if (!blob) return void this.assets.delete(key)
      this.cached += blob.bytes.length
      for (const [oldKey, old] of this.assets) {
        if (this.cached <= MAX_CACHE_BYTES) break
        this.assets.delete(oldKey)
        void old.then(a => { this.cached -= a.blob?.bytes.length ?? 0 })
      }
    })
    return made
  }

  private async make(url: string, kind: AssetKind, from: string, bare: boolean): Promise<Asset> {
    if ((kind === 'script' || kind === 'module') && isCruftUrl(url, from)) {
      return { blob: pack(Buffer.from(''), 'text/javascript'), status: 200, imports: [] }
    }
    if (kind === 'style' && isCruftUrl(url, from)) {
      return { blob: pack(Buffer.from(''), 'text/css'), status: 200, imports: [] }
    }
    if (this.filters?.blocked(url, from, kind === 'style' ? 'stylesheet' : kind === 'raw' || kind === 'font' ? 'other' : 'script')) {
      return { blob: pack(Buffer.from(''), kind === 'style' ? 'text/css' : 'text/javascript'), status: 200, imports: [] }
    }
    // Never serve hoster-loaded bytes to a `bare` guest request on a signed-in site.
    const kept = bare ? undefined : this.kept(url)
    if (kept && (kind === 'raw' || kind === 'font' || kind === 'script' || kind === 'module' || kind === 'style')) {
      const headers = { 'content-type': kept.type, ...kept.headers }
      const fake: SiteResponse = { status: 200, headers, url, bytes: kept.bytes, open: bare ? undefined : await this.fetcher.shareable(url, headers, from) }
      if (kind === 'raw' || kind === 'font') {
        let outBytes = kept.bytes
        let outType = kept.type || 'application/octet-stream'
        if (kind === 'raw' && this.compressImages && /^image\/(?:jpeg|png|bmp)/i.test(outType) && outBytes.length > 250_000) {
          const shrunk = await this.fetcher.compressImage(outBytes, outType)
          if (shrunk) { outBytes = shrunk.bytes; outType = shrunk.type }
        }
        return { blob: packFile({ ...fake, bytes: outBytes, headers: { ...fake.headers, 'content-type': outType }, ...(outBytes !== kept.bytes ? { open: undefined } : {}) }, outType), status: 200, imports: [] }
      }
      const text = decodeText(fake)
      if (kind === 'style') {
        const css = await this.style(text, url, from, bare)
        return { blob: packRewritten(css, 'text/css', fake, fake.open ? changesOf(text, css) : null), status: 200, imports: [] }
      }
      const { code, imports, workerScripts, changes } = await this.rewriter.rewrite(text, { baseUrl: url, isModule: kind === 'module' }, Boolean(fake.open))
      return { blob: packRewritten(code, 'text/javascript', fake, changes), status: 200, imports, ...(workerScripts?.length ? { workerScripts } : {}) }
    }
    // Browsers load fonts this way, and hide one from another site that says it is something else.
    const res = await this.fetcher.fetch({ url, method: 'GET', headers: {}, body: null, from, bare, ...(kind === 'font' ? { mode: 'cors' as const } : {}) })
    if (res.status >= 400 || res.stream) return { blob: null, status: res.status, imports: [] }
    const type = res.headers['content-type'] ?? 'application/octet-stream'
    if (kind === 'raw' || kind === 'font') {
      let outBytes = res.bytes
      let outType = type
      if (kind === 'raw' && this.compressImages && /^image\/(?:jpeg|png|bmp)/i.test(outType) && outBytes.length > 250_000) {
        const shrunk = await this.fetcher.compressImage(outBytes, outType)
        if (shrunk) { outBytes = shrunk.bytes; outType = shrunk.type }
      }
      return { blob: packFile({ ...res, bytes: outBytes, headers: { ...res.headers, 'content-type': outType }, ...(outBytes !== res.bytes ? { open: undefined } : {}) }, outType), status: res.status, imports: [] }
    }
    const text = decodeText(res)
    if (kind === 'style') {
      const css = await this.style(text, res.url, from, bare)
      return { blob: packRewritten(css, 'text/css', res, res.open ? changesOf(text, css) : null), status: res.status, imports: [] }
    }
    // JSON and CSS modules are rare; anything else a module imports is script.
    const { code, imports, workerScripts, changes } = await this.rewriter.rewrite(text, { baseUrl: res.url, isModule: kind === 'module' }, Boolean(res.open))
    return { blob: packRewritten(code, 'text/javascript', res, changes), status: res.status, imports, ...(workerScripts?.length ? { workerScripts } : {}) }
  }

  /** Rewritten CSS with its imports in place, since the sandbox could not load them. */
  private async style(text: string, base: string, from: string, bare: boolean, depth = 0): Promise<string> {
    const css = rewriteCss(text, { baseUrl: base })
    const imports = [...css.matchAll(/@import\s+url\("([^"]+)"\)\s*([^;]*);/gi)]
    if (!imports.length || depth >= MAX_CSS_DEPTH) return css
    let out = ''
    let at = 0
    for (const [index, m] of imports.entries()) {
      out += css.slice(at, m.index)
      at = m.index + m[0].length
      if (index > 40) continue
      const kept = this.kept(m[1])
      const res = kept
        ? { status: 200, headers: { 'content-type': kept.type }, url: m[1], bytes: kept.bytes }
        : await this.fetcher.fetch({ url: m[1], method: 'GET', headers: {}, body: null, from, bare })
      if (res.status >= 400) continue
      const inner = await this.style(decodeText(res), res.url, from, bare, depth + 1)
      const conditions = m[2].trim()
      const layer = /^layer(?:\(([^)]*)\))?\s*/i.exec(conditions)
      const media = layer ? conditions.slice(layer[0].length) : conditions
      const wrapped = media ? (/^supports/i.test(media) ? `@supports ${media.slice(8)}{${inner}}` : `@media ${media}{${inner}}`) : inner
      out += layer ? `@layer ${layer[1] ?? ''}{${wrapped}}` : wrapped
    }
    return out + css.slice(at)
  }

  /** Everything `entries` import, however deep: absolute address -> blob. */
  async modules(entries: string[], from: string, importMap: Record<string, string> = {}, guest = false): Promise<Map<string, Blob_ | null>> {
    const found = new Map<string, Blob_ | null>()
    const visit = async (name: string): Promise<void> => {
      const url = resolveBare(name, importMap)
      if (!url || found.has(url) || found.size >= MAX_MODULES) return
      if (isCruftUrl(url, from)) {
        found.set(url, pack(Buffer.from(''), 'text/javascript'))
        return
      }
      found.set(url, null)
      const { blob, imports } = await this.asset(url, 'module', from, guest && this.fetcher.isClosed(url))
      found.set(url, blob)
      await Promise.all(imports.map(visit))
    }
    await Promise.all(entries.map(visit))
    return found
  }

  async document(request: PageRequest, inline?: string): Promise<{ head: DocumentHead; html: Uint8Array; blobs: Blob_[]; turnedAway: boolean; heard: Heard[] }> {
    const shot = inline === undefined && request.embedded && !request.guest ? this.framed.get(request.url.split('#')[0]) : undefined
    const res: SiteResponse = inline !== undefined
      ? { status: 200, headers: { 'content-type': 'text/html;charset=utf-8' }, url: request.url, bytes: Buffer.from(inline) }
      : shot
        ? { status: 200, headers: { 'content-type': 'text/html;charset=utf-8' }, url: request.url, bytes: Buffer.from(shot.settled ?? shot.html), html: shot.settled, sources: shot.sources, heard: shot.heard, frames: shot.frames, hooks: shot.hooks }
        : await this.fetcher.fetch(request)
    const type = res.headers['content-type'] ?? 'text/html'
    const problem = res.headers['x-shared-browser']
    const { url } = res
    const turnedAway = problem === 'turned-away'
    this.remember(res)
    let source: string
    // What embeds it goes on without it.
    if (turnedAway) source = request.embedded ? '<!doctype html>' : errorPage(`${new URL(url).host} can’t be shared`, 'The site does not let a shared browser in. Enter another address above to go on.')
    else if (problem) source = errorPage('This page can’t be opened', PROBLEMS[problem] ?? 'The site did not answer.')
    else if (/html|^$/i.test(type)) source = res.html ? markSettled(withHooks(res.html, res.hooks ?? [], url, res.sources ?? [])) : decodeText(res, true)
    else if (res.html) source = markSettled(res.html)
    else if (/^image\//i.test(type)) source = `<!doctype html><body style="margin:0;display:grid;place-items:center;min-height:100vh"><img src="${escapeHtml(url)}" alt="">`
    else if (/^text\/|json|xml/i.test(type)) source = `<!doctype html><body><pre style="white-space:pre-wrap">${escapeHtml(decodeText(res))}</pre>`
    else source = errorPage('This file can’t be shown here', `${url} is a download (${type}).`)

    const filters = this.filters?.css(url) ?? ''
    const settled = Boolean(res.html) && /html|^$/i.test(type) && !problem && !turnedAway
    const unminify = this.readable ? await loadUnminify() : undefined
    const { html, baseUrl, needs, imports, importMap } = rewriteHtml(source, url, { holdScripts: settled, ...(unminify ? { unminify } : {}) })
    const from = url
    const guest = Boolean(request.guest)
    const loadedAssets = await Promise.all(needs.map(n => this.asset(n.url, n.kind, from, guest && this.fetcher.isClosed(n.url))))
    const loaded = loadedAssets.map(a => a.blob)
    const mods = await this.modules([
      ...imports,
      ...loadedAssets.flatMap(a => a.imports),
      ...needs.filter(n => n.kind === 'module').map(n => n.url),
      ...Object.values(importMap).filter(u => !u.endsWith('/')),
    ], from, importMap, request.guest)
    const list: Need[] = needs.map((n, i) => ({ url: n.url, hash: loaded[i]?.hash ?? null }))
    const blobs = loaded.filter(b => b !== null)
    const known = new Set(list.map(n => n.url))
    const extra = [...new Set([...writtenScripts(html, baseUrl, url), ...loadedAssets.flatMap(a => a.workerScripts ?? [])])].filter(script => !known.has(script))
    for (const script of extra) known.add(script)
    await Promise.all(extra.map(async script => {
      const blob = (await this.asset(script, 'script', from, guest && this.fetcher.isClosed(script))).blob
      if (!blob) return
      list.push({ url: script, hash: blob.hash })
      blobs.push(blob)
    }))
    const map: Record<string, string> = {}
    const seenHash = new Set(blobs.map(b => b.hash))
    const indexOf = new Map(list.map((n, i) => [n.url, i]))
    for (const [address, blob] of mods) {
      if (!blob) continue
      let index = indexOf.get(address)
      if (index === undefined) {
        index = list.push({ url: address, hash: blob.hash }) - 1
        indexOf.set(address, index)
      }
      if (!seenHash.has(blob.hash)) {
        seenHash.add(blob.hash)
        blobs.push(blob)
      }
      map[address] = `cbres:${index}:`
    }
    for (const [name, target] of Object.entries(importMap)) if (map[target]) map[name] = map[target]
    const withMap = Object.keys(map).length ? `<script type="importmap">${JSON.stringify({ imports: map }).replaceAll('<', '\\u003c')}</script>` : ''
    const doctype = /^\s*(?:<!--[\s\S]*?-->\s*)*<!doctype[^>]*>/i.exec(html)?.[0] ?? ''
    const rest = html.slice(doctype.length)
    // Ahead of everything the site wrote, so its first script already finds its address and imports.
    const open = /^\s*(?:<!--[\s\S]*?-->\s*)*(?:<html[^>]*>\s*)?(?:<!--[\s\S]*?-->\s*)*(?:<head[^>]*>)?/i.exec(rest)![0]
    const hide = filters && !html.includes('data-cb-filters') ? `<style data-cb-filters>${filters}</style>` : ''
    const full = `${doctype}${open}<base href="${escapeHtml(baseUrl)}">${withMap}${hide}${rest.slice(open.length)}`
    const closed = Boolean(request.guest) && this.fetcher.isClosed(url)
    return { head: { url, status: res.status, needs: list, cookies: closed ? [] : await this.fetcher.cookiesForScripts(url), storage: closed ? EMPTY_STORAGE : await this.fetcher.storageForScripts(url) }, html: Buffer.from(full), blobs, turnedAway, heard: res.heard ?? [] }
  }

  /** Prepares a script-free static DOM snapshot (from Host Mirror Mode or the browser extension). */
  async staticDocument(url: string, rawHtml: string): Promise<{ head: DocumentHead; html: Uint8Array; blobs: Blob_[] }> {
    const stripped = rawHtml.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '')
    const { html, baseUrl, needs } = rewriteHtml(stripped, url, { embed: true })
    const styleNeeds = needs.filter(n => n.kind === 'style')
    const loaded = await Promise.all(styleNeeds.map(n => this.asset(n.url, 'style', url, false)))
    const list: Need[] = needs.map(n => {
      const idx = styleNeeds.indexOf(n)
      return { url: n.url, hash: idx >= 0 ? loaded[idx]?.blob?.hash ?? null : null }
    })
    const blobs = loaded.map(a => a.blob).filter((b): b is Blob_ => b !== null)
    const doctype = /^\s*(?:<!--[\s\S]*?-->\s*)*<!doctype[^>]*>/i.exec(html)?.[0] ?? ''
    const rest = html.slice(doctype.length)
    const open = /^\s*(?:<!--[\s\S]*?-->\s*)*(?:<html[^>]*>\s*)?(?:<!--[\s\S]*?-->\s*)*(?:<head[^>]*>)?/i.exec(rest)![0]
    const full = `${doctype}${open}<base href="${escapeHtml(baseUrl)}">${rest.slice(open.length)}`
    return {
      head: { url, status: 200, needs: list, cookies: [], storage: EMPTY_STORAGE },
      html: Buffer.from(full),
      blobs,
    }
  }

  clear(): void {
    this.assets.clear()
    this.loaded.clear()
    this.loadedBytes = 0
    this.framed.clear()
    this.cached = 0
  }
}

/** The settled page copies open, marked so their runtime can hook scripts into it. */
function markSettled(html: string): string {
  return /<html\b/i.test(html) ? html.replace(/<html\b/i, '<html data-cb-settled') : `<html data-cb-settled>${html}</html>`
}

/** Scripts that hooked the page and are no longer in the DOM still have to run on the copies. */
function withHooks(html: string, hooks: Hook[], base: string, sources: Source[]): string {
  const page = (() => { try { return new URL(base).href.split('#')[0] } catch { return base.split('#')[0] } })()
  const loaded = new Set(sources.filter(file => file.kind === 'script').map(file => file.url.split('#')[0]))
  const have = new Set([...html.matchAll(/<script\b[^>]*\ssrc\s*=\s*["']?([^"'>\s]+)/gi)].map(m => {
    try { return new URL(m[1], base).href.split('#')[0] } catch { return m[1] }
  }))
  const extra = [...new Set(hooks.filter(h => h.kind === 'listen' || h.kind === 'timeout' || h.kind === 'interval').map(h => {
    try { return new URL(h.script, base).href.split('#')[0] } catch { return h.script.split('#')[0] }
  }))].filter(url => /^https?:/i.test(url) && url !== page && loaded.has(url) && !have.has(url))
  if (!extra.length) return html
  const tags = extra.map(url => `<script src="${escapeHtml(url)}"></script>`).join('')
  return /<\/body>/i.test(html) ? html.replace(/<\/body>/i, `${tags}</body>`) : html + tags
}

function resolveBare(name: string, map: Record<string, string>): string | null {
  if (map[name]) return map[name]
  if (/^https?:/i.test(name)) return name
  // `"lib/": "https://…/lib/"` maps everything below it.
  const prefix = Object.keys(map).filter(k => k.endsWith('/') && name.startsWith(k)).sort((a, b) => b.length - a.length)[0]
  return prefix ? map[prefix] + name.slice(prefix.length) : null
}
