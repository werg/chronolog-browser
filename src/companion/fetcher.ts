// SPDX-License-Identifier: MIT
// Every request the shared page makes comes through here on its way to the hoster's browser. It decides
// as whom the browser asks, asks the hoster before a guest submits anything, and never lets a cookie out.
import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import type { Approval, ApprovalDecision, BrowserCookie } from '../types.js'
import { NoAnswer, type Ask, type FrameShot, type Got, type SiteBrowser, type SiteSocket, type World } from './browser.js'
import type { Filters, Heard, Hook, Source } from './filters.js'
import type { NetworkGuard } from './net-guard.js'
import { changesSomething } from '../shared/requests.js'

const APPROVAL_MS = 60_000
const MAX_PENDING = 32
/** The browser sets these itself. */
const OWN_HEADERS = /^(?:host|cookie|origin|referer|content-length|user-agent|sec-.*|proxy-.*)$/i
const HIDDEN_HEADERS = /^(?:set-cookie2?|content-encoding|content-length|transfer-encoding|connection|keep-alive|strict-transport-security|content-security-policy.*|alt-svc|report-to|nel|authorization|www-authenticate)$/i
/** Also what does not say what it is. */
const TEXT_RE = /^(?:$|text\/|application\/(?:[\w.+-]*json|[\w.+-]*javascript|[\w.+-]*xml))|charset=/i

export interface PageRequest {
  url: string
  method: string
  headers: Record<string, string>
  body: Uint8Array | null
  /** Address of the document asking. */
  from: string
  navigation?: boolean
  /** As the page's own script asked. Without them: a file that a tag names. */
  mode?: Ask['mode']
  credentials?: Ask['credentials']
  /** Set when a person's action caused this. */
  op?: string | null
  /** Device of that person. */
  author?: string
  /** A member asked for this and the hoster's copy did not: no cookies at all. */
  bare?: boolean
  /** Likewise, but only on sites where the hoster is signed in and which they did not open to others. */
  guest?: boolean
  /** Part of another page. */
  embedded?: boolean
}

export interface SiteResponse {
  status: number
  headers: Record<string, string>
  url: string
  bytes: Uint8Array
  /** Server-sent events: the body goes on after this. */
  stream?: AsyncIterable<Uint8Array>
  /** Sent, but not for the script that asked to see. */
  opaque?: boolean
  /** There was no answer. */
  failed?: boolean
  /**
   * Whether others may get the same at `url` by themselves, without the hoster's cookies. `sure`: the site
   * lets every page read it. `maybe`: that shows only when someone tries.
   */
  open?: 'sure' | 'maybe'
  html?: string
  sources?: Source[]
  heard?: Heard[]
  frames?: FrameShot[]
  hooks?: Hook[]
}

export interface PageStorage {
  local: Record<string, string>
  session: Record<string, string>
}

export interface FetcherOptions {
  guard: NetworkGuard
  browser: SiteBrowser
  /** The sites for which the hoster's own profile is used. */
  loginOrigins?: Map<string, 'read-only' | 'interactive'>
  /** False: guests' submissions go out without asking. */
  ask?: boolean
  filters?: Filters
}

const refused = (status: number, reason: string, url: string): SiteResponse =>
  ({ status, headers: { 'content-type': 'text/plain', 'x-shared-browser': reason }, url, bytes: new TextEncoder().encode(reason) })

const domainMatches = (host: string, domain: string): boolean => {
  const bare = domain.replace(/^\./, '').toLowerCase()
  return host === bare || (domain.startsWith('.') && host.endsWith(`.${bare}`))
}

/** Roughly the registrable domain. Too wide only means more care. */
const siteOf = (host: string): string => {
  const labels = host.split('.')
  return /^[\d.:[\]]+$/.test(host) ? host : labels.slice(labels.length > 2 && labels.at(-2)!.length <= 3 ? -3 : -2).join('.')
}

/**
 * A page may name any address in a tag, and here it gets to see what comes. So the cookies of another
 * site stay out of it, as far as they are not the page's own.
 */
/** How long a page waits to learn whether a server lets everyone read its files. */
const ASK_MS = 1_500
/** What a script may send along and still ask for the same as everyone. */
const PLAIN_HEADERS = /^accept(?:-language)?$/i
const maySee = (cookies: BrowserCookie[], from: string): boolean => cookies.every(c => domainMatches(new URL(from).hostname, c.domain))

/** Emits `ask` (Approval) and `answered` (id). */
const EMPTY_STORAGE: PageStorage = { local: {}, session: {} }
const MAX_STORAGE_KEYS = 500
const MAX_STORAGE_VALUE = 100_000
const MAX_STORAGE_CHARS = 1_000_000

export class Fetcher extends EventEmitter {
  private readonly localStore = new Map<string, Map<string, string>>()
  private readonly sessionStore = new Map<string, Map<string, string>>()
  private readonly seeded = new Set<string>()
  private readonly waiting = new Map<string, { approval: Approval; done(ok: boolean): void }>()
  private readonly trusted = new Set<string>()
  /** By origin. */
  private readonly forAll = new Map<string, Promise<boolean>>()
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
    if (this.isPersonal(url)) return true
    const asker = new URL(from).hostname
    return (await this.options.browser.cookies('own', url.replace(/^ws/i, 'http'))).some(c => c.httpOnly && domainMatches(asker, c.domain))
  }

  isPersonal(url: string): boolean {
    const { origin, hostname } = new URL(url.replace(/^ws/i, 'http'))
    return Boolean(this.lends(origin)) || this.signedIn.has(siteOf(hostname))
  }

  private lends(origin: string): 'read-only' | 'interactive' | null { return this.options.loginOrigins?.get(origin) ?? null }

  /** A document is opened as whoever may read it; what it asks for is asked for as the one who has it. */
  private worldOf({ url, from, navigation, bare, guest }: Pick<PageRequest, 'url' | 'from' | 'navigation' | 'bare' | 'guest'>): World {
    if (bare || (guest && this.isClosed(url))) return 'guest'
    return this.lends(new URL(url.replace(/^ws/i, 'http')).origin) && (navigation || this.lends(new URL(from).origin)) ? 'personal' : 'own'
  }

  /** Cookies are written in the order the page wrote them, and before it asks for more. */
  private written: Promise<void> = Promise.resolve()

  /** A cookie written by the page's own script. */
  setFromScript(header: string, url: string): void {
    if (this.lends(new URL(url).origin)) return
    this.written = this.written.then(() => this.options.browser.writeCookie('own', header, url)).catch(() => {})
  }

  async cookiesForScripts(url: string): Promise<string[]> {
    await this.written
    return (await this.options.browser.cookies(this.worldOf({ url, from: url, navigation: true }), url)).filter(c => !c.httpOnly).map(c => `${c.name}=${c.value}`)
  }

  /** Storage for a document of this origin, seeded from the hoster's browser when that site is lent. */
  async storageForScripts(url: string): Promise<PageStorage> {
    const origin = new URL(url).origin
    await this.seed(origin)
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

  private async seed(origin: string): Promise<void> {
    if (this.seeded.has(origin) || !this.lends(origin)) return
    this.seeded.add(origin)
    try {
      const got = await this.options.browser.storage('personal', origin)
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

  get trustedOrigins(): string[] { return [...this.trusted] }

  trustOrigin(origin: string, allow: boolean): void {
    if (allow) {
      this.trusted.add(origin)
      for (const w of [...this.waiting.values()]) if (w.approval.origin === origin) w.done(true)
    } else {
      this.trusted.delete(origin)
    }
    this.emit('trusted', this.trustedOrigins)
  }

  decide(id: string, decision: ApprovalDecision): void {
    const asked = this.waiting.get(id)
    if (!asked) return
    if (decision === 'origin') {
      this.trustOrigin(asked.approval.origin, true)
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
    const { guard, browser } = this.options
    const { url, from, navigation, body } = request
    try {
      guard.checkUrl(url)
      const no = await this.refusal(request)
      if (no) return refused(403, no, url)
      if (!navigation && this.options.filters?.blocked(url, from, request.mode ? 'fetch' : 'other')) {
        return { ...refused(403, 'blocked', url), failed: true }
      }
      await this.written
      const method = request.method.toUpperCase()
      const world = this.worldOf(request)
      const before = await browser.cookies(world, url)
      const headers = Object.fromEntries(Object.entries(request.headers).filter(([k]) => !OWN_HEADERS.test(k)))
      const got = navigation && /^(?:GET|POST)$/.test(method)
        ? await browser.document(world, { url, method, type: headers['content-type'] ?? '', body: method === 'GET' ? null : body, from })
        : await browser.ask(world, {
          url, method, headers, body: /^(?:GET|HEAD)$/.test(method) ? null : body, from,
          ...(request.mode ? { mode: request.mode, credentials: request.credentials ?? 'same-origin' } : { mode: 'no-cors', credentials: maySee(before, from) ? 'include' : 'omit', forTag: true }),
        })
      if (got.turnedAway) return { ...refused(got.status, 'turned-away', got.url), failed: true }
      if (got.opaque && request.mode) return { ...got, opaque: true }
      const after = await browser.cookies(world, got.url)
      const read = { ...this.read(got, [...before, ...after]), html: got.html, sources: got.sources, heard: got.heard, frames: got.frames, hooks: got.hooks }
      // What the hoster's account shows is for the hoster to pass on.
      if (method !== 'GET' || navigation || got.status !== 200 || got.stream || !Object.keys(headers).every(k => PLAIN_HEADERS.test(k)) || this.isPersonal(url) || this.isPersonal(got.url)) return read
      const sure = got.forAll || (/\borigin\b/i.test(got.headers.vary ?? '') && await this.isForAll(world, got.url, from))
      return { ...read, open: sure ? 'sure' : 'maybe' }
    } catch (err) {
      if ((err as { code?: string }).code === 'CB_BLOCKED_DESTINATION') return refused(403, 'private-address', url)
      const reason = err instanceof NoAnswer ? err.reason : 'unreachable'
      return { ...refused(reason === 'private-address' ? 403 : reason === 'too-large' ? 413 : reason === 'too-slow' ? 504 : 502, reason, url), failed: true }
    }
  }

  /** Some servers only say that anyone may read their files when a page of another site asks. Once per server is enough. */
  private isForAll(world: World, url: string, from: string): Promise<boolean> {
    const { origin } = new URL(url)
    let known = this.forAll.get(origin)
    if (!known) {
      const asked = this.options.browser.ask(world, { url, method: 'HEAD', headers: {}, body: null, from, mode: 'cors', credentials: 'omit' }).then(got => got.forAll === true, () => false)
      this.forAll.set(origin, known = Promise.race([asked, new Promise<boolean>(r => setTimeout(r, ASK_MS, false).unref())]))
    }
    return known
  }

  private read({ status, headers: sent, url, bytes, stream }: Got, cookies: BrowserCookie[]): SiteResponse {
    const secrets = [...new Set(cookies.filter(c => c.httpOnly && c.value.length >= 8).map(c => c.value))]
    const clean = (text: string): string => secrets.reduce((t, s) => t.replaceAll(s, '[hidden]').replaceAll(encodeURIComponent(s), '[hidden]'), text)
    const headers: Record<string, string> = {}
    for (const [k, v] of Object.entries(sent)) if (!HIDDEN_HEADERS.test(k)) headers[k] = clean(v)
    if (stream) return { status, headers, url, bytes, stream: scrubbed(stream, clean) }
    if (secrets.length && TEXT_RE.test(headers['content-type'] ?? '')) {
      const text = Buffer.from(bytes).toString('utf8')
      const safe = clean(text)
      if (safe !== text) bytes = new Uint8Array(Buffer.from(safe))
    }
    return { status, headers, url, bytes }
  }

  /** Whether others may load this file themselves: the site lets every page read it, or that is worth a try. */
  async shareable(url: string, headers: Record<string, string>, from: string): Promise<'sure' | 'maybe' | undefined> {
    if (this.isPersonal(url)) return undefined
    const world = this.worldOf({ url, from, navigation: false })
    const sure = headers['access-control-allow-origin'] === '*' || (/\borigin\b/i.test(headers.vary ?? '') && await this.isForAll(world, url, from))
    return sure ? 'sure' : 'maybe'
  }

  /** A connection as the page at `from` would make it, or null where it may only read. */
  async socket(url: string, protocols: string[], from: string): Promise<SiteSocket | null> {
    this.options.guard.checkUrl(url, { websocket: true })
    if (this.lends(new URL(url.replace(/^ws/i, 'http')).origin) === 'read-only') return null
    await this.written
    return this.options.browser.socket(this.worldOf({ url, from }), url, protocols, from)
  }

  /** Opens a live mirrored page on the hoster's browser in the appropriate profile world. */
  worldForNavigation(url: string): World {
    return this.worldOf({ url, from: url, navigation: true })
  }

  /** Optionally compresses large photos via the running browser when Data Saver is on. */
  compressImage(bytes: Uint8Array, mime: string): Promise<{ bytes: Uint8Array; type: string } | null> {
    return this.options.browser.compressImage(bytes, mime)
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
