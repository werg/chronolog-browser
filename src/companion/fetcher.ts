// SPDX-License-Identifier: MIT
// Every request the shared page makes leaves from here, on the hoster's computer. It decides whose
// cookies go along, asks the hoster before a guest submits anything, and never lets a cookie out.
import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import type { Approval, ApprovalDecision, BrowserCookie } from '../types.js'
import type { NetworkGuard } from './net-guard.js'
import { parseSetCookie } from './set-cookie.js'
import { changesSomething } from '../shared/requests.js'

export const BROWSER_UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36'
const MAX_REDIRECTS = 10
const MAX_RESPONSE_BYTES = 48 * 1024 * 1024
const TIMEOUT_MS = 30_000
const APPROVAL_MS = 60_000
const MAX_PENDING = 32
/** Set here or never sent: provenance and credentials are not the page's to choose. */
const OWN_HEADERS = /^(?:host|cookie|proxy-.*|origin|referer|content-length|accept-encoding|connection|keep-alive|upgrade|transfer-encoding|te|trailer|expect|forwarded|via|x-forwarded-.*|sec-.*|user-agent)$/i
const HIDDEN_HEADERS = /^(?:set-cookie2?|content-encoding|content-length|transfer-encoding|connection|keep-alive|strict-transport-security|content-security-policy.*|alt-svc|report-to|nel|authorization|www-authenticate)$/i
const TEXT_RE = /^(?:text\/|application\/(?:[\w.+-]*json|[\w.+-]*javascript|[\w.+-]*xml))|charset=/i

export interface PageRequest {
  url: string
  method: string
  headers: Record<string, string>
  body: Uint8Array | null
  /** Address of the document asking. */
  from: string
  navigation?: boolean
  /** Set when a person's action caused this. */
  op?: string | null
  /** Device of that person. */
  author?: string
  /** A member asked for this and the hoster's copy did not: no cookies at all. */
  bare?: boolean
  /** Likewise, but only on sites where the hoster is signed in and which they did not open to others. */
  guest?: boolean
}

export interface SiteResponse {
  status: number
  headers: Record<string, string>
  url: string
  bytes: Uint8Array
  /** Server-sent events: the body goes on after this. */
  stream?: AsyncIterable<Uint8Array>
}

export interface PageStorage {
  local: Record<string, string>
  session: Record<string, string>
}

export interface LoginBrowser {
  cookies(url: string): Promise<BrowserCookie[]>
  setCookies(cookies: BrowserCookie[]): Promise<void>
  /** The hoster's own storage for this address, when that browser can read it. */
  storage?(url: string): Promise<PageStorage>
}

export interface FetcherOptions {
  guard: NetworkGuard
  /** The hoster's own browser, and the sites whose sign-ins it may lend. */
  login?: LoginBrowser | null
  loginOrigins?: Map<string, 'read-only' | 'interactive'>
  /** False: guests' submissions go out without asking. */
  ask?: boolean
}

const refused = (status: number, reason: string, url: string): SiteResponse =>
  ({ status, headers: { 'content-type': 'text/plain', 'x-shared-browser': reason }, url, bytes: new TextEncoder().encode(reason) })

const domainMatches = (host: string, domain: string): boolean => {
  const bare = domain.replace(/^\./, '').toLowerCase()
  return host === bare || (domain.startsWith('.') && host.endsWith(`.${bare}`))
}
const pathMatches = (path: string, at: string): boolean => path === at || path.startsWith(at.endsWith('/') ? at : `${at}/`)

/** Roughly the registrable domain. Too wide only means more care. */
const siteOf = (host: string): string => {
  const labels = host.split('.')
  return /^[\d.:[\]]+$/.test(host) ? host : labels.slice(labels.length > 2 && labels.at(-2)!.length <= 3 ? -3 : -2).join('.')
}

/** Emits `ask` (Approval) and `answered` (id). */
const EMPTY_STORAGE: PageStorage = { local: {}, session: {} }
const MAX_STORAGE_KEYS = 500
const MAX_STORAGE_VALUE = 100_000
const MAX_STORAGE_CHARS = 1_000_000

export class Fetcher extends EventEmitter {
  private readonly jar = new Map<string, BrowserCookie>()
  private readonly localStore = new Map<string, Map<string, string>>()
  private readonly sessionStore = new Map<string, Map<string, string>>()
  private readonly seeded = new Set<string>()
  private readonly waiting = new Map<string, { approval: Approval; done(ok: boolean): void }>()
  private readonly trusted = new Set<string>()
  /** The hoster's device: their own actions need no permission. */
  hoster = ''

  constructor(private readonly options: FetcherOptions) { super() }

  // ---- Cookies ----

  /** Sites where the hoster signed in within the shared page. */
  private readonly signedIn = new Set<string>()
  signIn(url: string): void { this.signedIn.add(siteOf(new URL(url).hostname)) }
  /** Those among them that the hoster lets the others' copies read by themselves. */
  private readonly opened = new Set<string>()
  openToOthers(site: string, open: boolean): void { if (open) this.opened.add(site); else this.opened.delete(site) }

  get personalSites(): Array<{ site: string; open: boolean }> {
    const lent = [...(this.options.loginOrigins?.keys() ?? [])].map(o => siteOf(new URL(o).hostname))
    return [...new Set([...lent, ...this.signedIn])].map(site => ({ site, open: this.opened.has(site) }))
  }

  /** Whether the others' copies get only what the hoster's copy asked for too. */
  isClosed(url: string): boolean { return this.isPersonal(url) && !this.opened.has(siteOf(new URL(url).hostname)) }

  /** Whether messages over a connection to `url` would count as the hoster's own. */
  async speaksForHoster(url: string, from: string): Promise<boolean> {
    return this.isPersonal(url) || (await this.cookiesFor(url.replace(/^ws/i, 'http'), from, false)).some(c => c.httpOnly)
  }

  isPersonal(url: string): boolean {
    const { origin, hostname } = new URL(url.replace(/^ws/i, 'http'))
    return Boolean(this.lends(origin)) || this.signedIn.has(siteOf(hostname))
  }

  private lends(origin: string): 'read-only' | 'interactive' | null { return this.options.loginOrigins?.get(origin) ?? null }

  private store(cookie: BrowserCookie): void {
    const key = `${cookie.domain}|${cookie.path}|${cookie.name}`
    if (cookie.expires !== undefined && cookie.expires * 1000 <= Date.now()) this.jar.delete(key)
    else this.jar.set(key, cookie)
  }

  /** A cookie written by the page's own script. */
  setFromScript(header: string, url: string): void {
    const cookie = parseSetCookie(header, url)
    if (!cookie || cookie.httpOnly || this.lends(new URL(url).origin)) return
    const old = this.jar.get(`${cookie.domain}|${cookie.path}|${cookie.name}`)
    if (!old?.httpOnly && this.jar.size < 3000) this.store(cookie)
  }

  /** Cookies for `url` as asked for by the page at `from`. Another site's page gets none of them. */
  private async cookiesFor(url: string, from: string, navigation: boolean): Promise<BrowserCookie[]> {
    const target = new URL(url)
    const asker = navigation ? target.hostname : new URL(from).hostname
    const all = [...this.jar.values()]
    if (this.lends(target.origin) && this.options.login && (navigation || new URL(from).origin === target.origin)) {
      const lent = await this.options.login.cookies(url)
      return [...lent, ...all.filter(c => this.applies(c, target, asker) && !lent.some(l => l.name === c.name))]
    }
    return all.filter(c => this.applies(c, target, asker))
  }

  private applies(c: BrowserCookie, target: URL, asker: string): boolean {
    return domainMatches(target.hostname, c.domain) && domainMatches(asker, c.domain) && pathMatches(target.pathname, c.path)
      && (!c.secure || target.protocol === 'https:' || target.hostname === 'localhost' || target.hostname === '127.0.0.1')
      && (c.expires === undefined || c.expires * 1000 > Date.now())
  }

  async cookiesForScripts(url: string): Promise<string[]> {
    return (await this.cookiesFor(url, url, true)).filter(c => !c.httpOnly).map(c => `${c.name}=${c.value}`)
  }

  /** Storage for a document of this origin, seeded from the hoster's browser when that site is lent. */
  async storageForScripts(url: string): Promise<PageStorage> {
    const origin = new URL(url).origin
    await this.seedFromLogin(url, origin)
    return { local: snapshot(this.localStore.get(origin)), session: snapshot(this.sessionStore.get(origin)) }
  }

  /** A storage write from the hoster's copy. Guest writes stay on that copy. */
  setStorage(kind: string, op: string, key: string, value: string, url: string): void {
    if (kind !== 'local' && kind !== 'session') return
    let origin: string
    try { origin = new URL(url).origin } catch { return }
    const bag = this.bag(kind === 'session' ? this.sessionStore : this.localStore, origin)
    if (op === 'clear') return void bag.clear()
    if (!key || key.length > 1024) return
    if (op === 'remove') return void bag.delete(key)
    if (op !== 'set' || value.length > MAX_STORAGE_VALUE) return
    if (!bag.has(key) && bag.size >= MAX_STORAGE_KEYS) return
    const next = [...bag.entries()].reduce((n, [k, v]) => n + (k === key ? 0 : k.length + v.length), key.length + value.length)
    if (next > MAX_STORAGE_CHARS) return
    bag.set(key, value)
  }

  private bag(store: Map<string, Map<string, string>>, origin: string): Map<string, string> {
    let bag = store.get(origin)
    if (!bag) store.set(origin, bag = new Map())
    return bag
  }

  private async seedFromLogin(url: string, origin: string): Promise<void> {
    if (this.seeded.has(origin) || !this.lends(origin) || !this.options.login?.storage) return
    this.seeded.add(origin)
    try {
      const got = await this.options.login.storage(url)
      this.take(this.localStore, origin, got.local)
      this.take(this.sessionStore, origin, got.session)
    } catch { /* the shared page starts from what this share has already written */ }
  }

  private take(store: Map<string, Map<string, string>>, origin: string, values: Record<string, string> | undefined): void {
    if (!values) return
    for (const [key, value] of Object.entries(values)) this.setStorage(store === this.sessionStore ? 'session' : 'local', 'set', key, String(value), origin)
  }

  // ---- Permission ----

  ask(request: Pick<PageRequest, 'url' | 'method' | 'author'>): Promise<boolean> {
    if (request.author === this.hoster || this.options.ask === false) return Promise.resolve(true)
    const { origin } = new URL(request.url.replace(/^ws/i, 'http'))
    if (this.trusted.has(origin)) return Promise.resolve(true)
    if (this.waiting.size >= MAX_PENDING || !this.listenerCount('ask')) return Promise.resolve(false)
    return new Promise(resolve => {
      const id = randomUUID()
      const timer = setTimeout(() => done(false), APPROVAL_MS)
      const done = (ok: boolean): void => {
        clearTimeout(timer)
        if (!this.waiting.delete(id)) return
        this.emit('answered', id)
        resolve(ok)
      }
      const approval: Approval = { id, origin, method: request.method, url: request.url.slice(0, 300), author: request.author ?? '' }
      this.waiting.set(id, { approval, done })
      this.emit('ask', approval)
    })
  }

  decide(id: string, decision: ApprovalDecision): void {
    const asked = this.waiting.get(id)
    if (!asked) return
    if (decision === 'origin') {
      this.trusted.add(asked.approval.origin)
      for (const w of [...this.waiting.values()]) if (w.approval.origin === asked.approval.origin) w.done(true)
    } else asked.done(decision === 'once')
  }

  private async refusal(request: PageRequest): Promise<string | null> {
    if (!changesSomething(request)) return null
    const { origin } = new URL(request.url)
    const lent = this.lends(origin)
    if (lent === 'read-only') return 'read-only-sign-in'
    if (lent && !request.op) return 'no-one-did-this'
    if (!request.op) return null
    return (await this.ask(request)) ? null : 'hoster-said-no'
  }

  // ---- Requests ----

  async fetch(request: PageRequest): Promise<SiteResponse> {
    const { guard, login } = this.options
    try {
      guard.checkUrl(request.url)
      const no = await this.refusal(request)
      if (no) return refused(403, no, request.url)
      let { url, method } = request
      let body = /^(?:GET|HEAD)$/i.test(method) ? null : request.body
      const base = new Headers({ accept: request.navigation ? 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8' : '*/*', 'accept-language': 'en-US,en;q=0.9' })
      for (const [k, v] of Object.entries(request.headers)) {
        // A page's own bearer token is its business; the hoster's sign-ins are only ever cookies.
        if (!OWN_HEADERS.test(k)) try { base.set(k, v) } catch { /* not a header */ }
      }
      base.set('user-agent', BROWSER_UA)
      const from = new URL(request.from)
      for (let hop = 0; ; hop++) {
        const target = guard.checkUrl(url)
        const headers = new Headers(base)
        if (body || !/^(?:GET|HEAD)$/i.test(method)) headers.set('origin', from.origin)
        if (from.protocol.startsWith('http')) headers.set('referer', from.origin === target.origin ? from.href.split('#')[0] : `${from.origin}/`)
        const cookies = request.bare || (request.guest && this.isClosed(url)) ? [] : await this.cookiesFor(url, request.from, Boolean(request.navigation) && !body)
        if (cookies.length) headers.set('cookie', cookies.map(c => `${c.name}=${c.value}`).join('; '))
        const res = await guard.fetch(url, { method, headers, body: body as Uint8Array<ArrayBuffer> | null, redirect: 'manual', signal: AbortSignal.timeout(TIMEOUT_MS) })
        const fresh = res.headers.getSetCookie().map(c => parseSetCookie(c, url)).filter(c => c !== null)
        if (fresh.length && (request.navigation || domainMatches(from.hostname, `.${target.hostname}`) || domainMatches(target.hostname, `.${from.hostname}`))) {
          if (this.lends(target.origin)) await login?.setCookies(fresh).catch(() => {})
          else for (const c of fresh) this.store(c)
        }
        const location = res.headers.get('location')
        if ([301, 302, 303, 307, 308].includes(res.status) && location) {
          await res.body?.cancel().catch(() => {})
          if (hop >= MAX_REDIRECTS) return refused(502, 'too-many-redirects', url)
          const next = new URL(location, url)
          if (!next.hash) next.hash = new URL(url).hash
          if (res.status < 307 && !/^(?:GET|HEAD)$/i.test(method)) {
            method = 'GET'
            body = null
            base.delete('content-type')
          }
          if (next.origin !== target.origin) {
            if (body) return refused(502, 'submission-redirected-elsewhere', url)
            base.delete('authorization')
          }
          url = next.href
          continue
        }
        return await this.read(res, url, cookies)
      }
    } catch (err) {
      const { code, name } = err as { code?: string; name?: string }
      if (code === 'CB_BLOCKED_DESTINATION') return refused(403, 'private-address', request.url)
      return refused(name === 'TimeoutError' ? 504 : 502, code === 'ENOTFOUND' ? 'no-such-site' : name === 'TimeoutError' ? 'too-slow' : 'unreachable', request.url)
    }
  }

  private async read(res: Response, url: string, cookies: BrowserCookie[]): Promise<SiteResponse> {
    const secrets = cookies.filter(c => c.httpOnly && c.value.length >= 8).map(c => c.value)
    const clean = (text: string): string => secrets.reduce((t, s) => t.replaceAll(s, '[hidden]').replaceAll(encodeURIComponent(s), '[hidden]'), text)
    const headers: Record<string, string> = {}
    for (const [k, v] of res.headers) if (!HIDDEN_HEADERS.test(k)) headers[k] = clean(v)
    const type = headers['content-type'] ?? ''
    if (/^text\/event-stream/i.test(type) && res.body) {
      return { status: res.status, headers, url, bytes: new Uint8Array(0), stream: scrubbed(res.body as unknown as AsyncIterable<Uint8Array>, clean) }
    }
    const chunks: Uint8Array[] = []
    let total = 0
    for await (const chunk of (res.body ?? []) as AsyncIterable<Uint8Array>) {
      total += chunk.byteLength
      if (total > MAX_RESPONSE_BYTES) return refused(413, 'too-large', url)
      chunks.push(chunk)
    }
    let bytes = new Uint8Array(Buffer.concat(chunks))
    if (secrets.length && TEXT_RE.test(type)) {
      const text = Buffer.from(bytes).toString('utf8')
      const safe = clean(text)
      if (safe !== text) bytes = new Uint8Array(Buffer.from(safe))
    }
    return { status: res.status, headers, url, bytes }
  }

  /** What a WebSocket handshake needs, or null when the address is refused. */
  async socketHeaders(url: string, from: string): Promise<Record<string, string> | null> {
    const http = url.replace(/^ws/i, 'http')
    if (this.lends(new URL(http).origin) === 'read-only') return null
    const cookies = await this.cookiesFor(http, from, false)
    return { 'user-agent': BROWSER_UA, ...(cookies.length ? { cookie: cookies.map(c => `${c.name}=${c.value}`).join('; ') } : {}) }
  }

  close(): void { for (const { done } of [...this.waiting.values()]) done(false) }
}

function snapshot(bag: Map<string, string> | undefined): Record<string, string> {
  return Object.fromEntries(bag ?? [])
}

export { EMPTY_STORAGE }

async function* scrubbed(body: AsyncIterable<Uint8Array>, clean: (t: string) => string): AsyncIterable<Uint8Array> {
  const decoder = new TextDecoder()
  let held = ''
  // Whole events only, so that nothing hides across a chunk border.
  for await (const chunk of body) {
    held += decoder.decode(chunk, { stream: true })
    const end = Math.max(held.lastIndexOf('\n\n'), held.lastIndexOf('\r\n\r\n'))
    if (end === -1) continue
    yield new TextEncoder().encode(clean(held.slice(0, end + (held[end] === '\r' ? 4 : 2))))
    held = held.slice(end + (held[end] === '\r' ? 4 : 2))
  }
  if (held) yield new TextEncoder().encode(clean(held))
}
