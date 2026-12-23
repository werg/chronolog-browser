// SPDX-License-Identifier: MIT
// The real browser that loads the shared site, driven with Playwright: Chrome, Chromium, Firefox or
// WebKit. Documents are real navigations. Everything else is asked for from an empty tab at the
// address of the site itself, so identity, cookies and cross-origin rules are the browser's own.
import { EventEmitter } from 'node:events'
import { mkdir } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { chromium, firefox, webkit, type Browser, type BrowserContext, type LaunchOptions, type Page, type Request, type Response, type Route } from 'playwright'
import type { BrowserCookie } from '../types.js'
import { discoverCdpEndpoints } from './cdp-discovery.js'
import { guardProxy, type Failure, type GuardProxy } from './guard-proxy.js'
import { isPublicAddress, type NetworkGuard } from './net-guard.js'

export const BROWSERS = ['chrome', 'chromium', 'firefox', 'safari'] as const
export type BrowserName = (typeof BROWSERS)[number]

/**
 * Who a request is made as. `own`: this share, which starts signed out. `personal`: the hoster's
 * profile, for the sites they lend. `guest`: nobody, for what the others may not read as the hoster.
 */
export type World = 'own' | 'personal' | 'guest'

export interface SiteBrowserOptions {
  guard: NetworkGuard
  /** Without a name: the first one that is installed. */
  name?: BrowserName | null
  /** Without a window. Some sites turn such browsers away. */
  headless?: boolean
  /** Folder of the profile with the hoster's sign-ins, or `own` for one kept here for each browser. */
  profile?: string | null
  /** A running Chrome with the hoster's sign-ins: the address of its remote debugging, or `auto`. */
  cdp?: string | null
}

export interface Ask {
  url: string
  method: string
  headers: Record<string, string>
  body: Uint8Array | null
  from: string
  mode: 'cors' | 'no-cors' | 'same-origin'
  credentials: 'include' | 'same-origin' | 'omit'
  /** For a tag, which may use what scripts may not read. */
  forTag?: boolean
}

export interface Got {
  status: number
  headers: Record<string, string>
  url: string
  bytes: Uint8Array
  /** The browser does not let the page that asked see this. */
  opaque?: boolean
  /** The site lets the pages of every other site read this. Scripts are not told, so it is not among the headers. */
  forAll?: boolean
  stream?: AsyncIterable<Uint8Array>
}

/** A request that got no answer, as browsers put it: `Failed to fetch`. */
export class NoAnswer extends Error {
  constructor(readonly reason: Failure | 'too-slow' | 'too-large') { super(reason) }
}

const TIMEOUT_MS = 40_000
const MAX_BYTES = 48 * 1024 * 1024
const MAX_TABS = 12
const MAX_IDLE = 2
/** How long a site's check of its visitor may take before the page is shown as it is. */
const CHECK_MS = 10_000
const CHECK_STATUS = new Set([202, 403, 429, 503])
const EMPTY = '<!doctype html><title>Shared browser</title><body style="font:16px system-ui;padding:2em">This tab loads the site you are sharing. Please leave it open.'

const bare = (url: string): string => new URL(url).href.split('#')[0]
const firstOf = (request: Request): Request => { let r = request; for (let p = r.redirectedFrom(); p; p = r.redirectedFrom()) r = p; return r }
const FOR_ALL = 'access-control-allow-origin'

const WESTERN = new Map([...new TextDecoder('windows-1252').decode(Uint8Array.from({ length: 256 }, (_, i) => i))].map((c, i) => [c, i]))
/**
 * Chrome hands out text, not what was sent. Where the site does not say how a file is written it takes
 * UTF-8 for Western European, and "·" comes out as "Â·". Only what was mistaken so can be turned back.
 */
export function asSent(bytes: Uint8Array, type = ''): Uint8Array {
  if (/charset/i.test(type) || !/^text\/|javascript|json|xml/i.test(type) || !bytes.some(b => b > 127)) return bytes
  try {
    const strict = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
    const text = strict.decode(bytes)
    const sent = new Uint8Array(text.length)
    for (let i = 0; i < text.length; i++) {
      const code = text.charCodeAt(i)
      const byte = code < 128 ? code : WESTERN.get(text[i])
      if (byte === undefined) return bytes
      sent[i] = byte
    }
    strict.decode(sent)
    return sent
  } catch { return bytes }
}
const isRedirect = (r: Response): boolean => [301, 302, 303, 307, 308].includes(r.status()) && Boolean(r.headers().location)
const missing = (err: unknown): boolean => /Executable doesn't exist|is not found at|playwright install/i.test(String(err))
const isMain = (request: Request, page: Page): boolean => {
  try { return request.isNavigationRequest() && request.frame() === page.mainFrame() } catch { return request.isNavigationRequest() }
}

/** A tab that asks for things in the name of one origin. */
interface Tab { page: Page; usedMs: number; busy: number; hears: Map<string, (kind: string, data: string, more: string) => void> }
interface Place { context: BrowserContext; tabs: Map<string, Promise<Tab>>; idle: Page[]; /** All that were opened here. */ pages: Set<Page>; /** Its connections do not pass the guard's proxy. */ direct: boolean }

/** A WebSocket that the browser holds. Emits `open` (protocol), `message` (bytes, binary) and `close` (code, reason). */
export class SiteSocket extends EventEmitter {
  private over = false
  private go: (tell: ((data: string, binary: boolean) => void) | null) => void = () => {}
  private readonly ready = new Promise<((data: string, binary: boolean) => void) | null>(resolve => { this.go = resolve })
  constructor(readonly url: string, private readonly hangUp: () => void) { super() }

  send(bytes: Uint8Array, binary: boolean): void {
    void this.ready.then(tell => { if (!this.over) tell?.(Buffer.from(bytes).toString('base64'), binary) })
  }
  opened(protocol: string, tell: (data: string, binary: boolean) => void): void {
    if (this.over) return
    this.go(tell)
    this.emit('open', protocol)
  }
  /** At once for whoever listens; the browser follows. */
  close(): void { if (!this.over) { this.ended(1006, ''); this.hangUp() } }
  ended(code: number, reason: string): void {
    if (this.over) return
    this.over = true
    this.go(null)
    this.emit('close', code, reason)
  }
}

/** Emits `check` (address): a site wants something of its visitor, and shows it in the window. */
export class SiteBrowser extends EventEmitter {
  /** The one that runs, once it does. */
  name: BrowserName | null = null
  readonly headless: boolean
  private proxy: Promise<GuardProxy> | null = null
  private running: Promise<Browser> | null = null
  private attached: Promise<Browser> | null = null
  private readonly places = new Map<World, Promise<Place>>()
  private readonly claimed = new WeakSet<Request>()
  private count = 0
  private closed = false

  constructor(private readonly options: SiteBrowserOptions) {
    super()
    this.headless = options.headless ?? (process.platform === 'linux' && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY)
    this.name = options.name ?? null
  }

  // ---- Starting it ----

  private async guarded(): Promise<{ server: string }> { return { server: (await (this.proxy ??= guardProxy(this.options.guard))).server } }

  private async launch<T>(start: (type: typeof chromium, options: LaunchOptions, name: BrowserName) => Promise<T>): Promise<T> {
    const proxy = await this.guarded()
    for (const name of this.name ? [this.name] : BROWSERS) {
      const type = name === 'firefox' ? firefox : name === 'safari' ? webkit : chromium
      try {
        const made = await start(type, {
          headless: this.headless, proxy, handleSIGINT: false, handleSIGTERM: false, ...(name === 'chrome' ? { channel: 'chrome' } : {}),
          // Pictures and scripts are asked for by name here, not by a tag. Firefox would withhold some of them.
          ...(name === 'firefox' ? { firefoxUserPrefs: { 'browser.opaqueResponseBlocking': false } } : {}),
        }, name)
        this.name = name
        return made
      } catch (err) {
        if (!missing(err)) throw err
        if (this.name) throw new Error(name === 'chrome' ? 'Google Chrome is not installed here. Install it, or choose another one with --browser.' : `This needs a browser that is not here yet. Run: npx playwright install ${name === 'safari' ? 'webkit' : name}`)
      }
    }
    throw new Error('No browser was found. Install Google Chrome, or run: npx playwright install chromium')
  }

  private browser(): Promise<Browser> {
    return this.running ??= this.launch((type, options) => type.launch(options)).then(browser => {
      browser.on('disconnected', () => { this.running = null })
      return browser
    }).catch((err: unknown) => { this.running = null; throw err })
  }

  private attach(): Promise<Browser> {
    return this.attached ??= (async () => {
      const { cdp } = this.options
      const endpoint = cdp === 'auto' ? (await discoverCdpEndpoints())[0]?.endpoint : cdp
      if (!endpoint) throw new Error('No browser with remote debugging was found. Start Chrome with --remote-debugging-port=9222 and its own --user-data-dir, or use --profile.')
      const browser = await chromium.connectOverCDP(endpoint)
      browser.on('disconnected', () => { this.attached = null })
      return browser
    })().catch((err: unknown) => { this.attached = null; throw err })
  }

  /** @internal */
  place(world: World): Promise<Place> {
    const known = this.places.get(world)
    if (known) return known
    const made = this.enter(world).then(({ context, direct }) => {
      context.on('close', () => { if (this.places.get(world) === made) this.places.delete(world) })
      return { context, tabs: new Map<string, Promise<Tab>>(), idle: [] as Page[], pages: new Set<Page>(), direct }
    })
    this.places.set(world, made)
    made.catch(() => this.places.delete(world))
    return made
  }

  private async enter(world: World): Promise<{ context: BrowserContext; direct: boolean }> {
    if (this.closed) throw new Error('Sharing ended')
    const { profile, cdp } = this.options
    const view = { serviceWorkers: 'block' as const, viewport: this.headless ? { width: 1280, height: 800 } : null }
    if (world === 'personal') {
      if (cdp) return { context: (await this.attach()).contexts()[0], direct: true }
      if (!profile) throw new Error('No profile to sign in with')
      const context = await this.launch(async (type, options, name) => {
        // Browsers cannot read each other's profiles.
        const folder = profile === 'own' ? join(homedir(), '.chronolog-browser/profiles', name) : profile
        await mkdir(folder, { recursive: true })
        return type.launchPersistentContext(folder, { ...options, ...view })
      })
      return { context, direct: false }
    }
    // A running Chrome has its own way out, but what is opened in it for this share need not take it.
    if (cdp) return { context: await (await this.attach()).newContext({ ...view, viewport: null, proxy: await this.guarded() }), direct: false }
    return { context: await (await this.browser()).newContext(view), direct: false }
  }

  /** Starts what the first page needs, so that a missing browser is noticed at once. */
  async start(signInAt?: string): Promise<void> {
    if (!signInAt) return void await this.place('own')
    const { context } = await this.place('personal')
    if (this.options.cdp) return
    const page = context.pages()[0] ?? await context.newPage()
    void page.goto(signInAt).catch(() => {})
  }

  // ---- Tabs ----

  private async fresh(place: Place): Promise<Page> {
    const page = await place.context.newPage()
    place.pages.add(page)
    page.on('close', () => place.pages.delete(page))
    return page
  }

  /** Once more in another tab, if the one in use went away: people close them. A submission may have left already, so it is not repeated. */
  private async lasting<T>(method: string, work: (use: (page: Page) => Page) => Promise<T>): Promise<T> {
    for (let left = 2; ; left--) {
      let used: Page | null = null
      try {
        return await work(page => used = page)
      } catch (err) {
        if (!left || !(used as Page | null)?.isClosed() || !/^(?:GET|HEAD)$/.test(method) || this.closed) throw err
      }
    }
  }

  private idle(place: Place): Page | undefined {
    for (let page = place.idle.pop(); page; page = place.idle.pop()) if (!page.isClosed()) return page
    return undefined
  }

  private async tab(world: World, origin: string): Promise<Tab> {
    const place = await this.place(world)
    const known = place.tabs.get(origin)
    if (known) {
      const tab = await known
      if (!tab.page.isClosed()) return tab
    }
    const made = this.lasting('GET', async (use): Promise<Tab> => {
      const page = use(await this.fresh(place))
      const tab: Tab = { page, usedMs: Date.now(), busy: 0, hears: new Map() }
      const gone = (): void => {
        if (place.tabs.get(origin) === made) place.tabs.delete(origin)
        for (const hear of [...tab.hears.values()]) hear('close', '1006', '')
      }
      page.on('close', gone)
      page.on('crash', () => { gone(); void page.close().catch(() => {}) })
      await page.route('**/*', route => route.fulfill({ contentType: 'text/html;charset=utf-8', body: EMPTY }))
      await page.goto(`${origin}/`)
      await page.unroute('**/*')
      await page.evaluate(prepareHere)
      void this.listen(tab)
      return tab
    })
    place.tabs.set(origin, made)
    made.catch(() => { if (place.tabs.get(origin) === made) place.tabs.delete(origin) })
    void this.tidy(place)
    return made
  }

  /**
   * What streams and connections in a tab bring. Playwright's own way for this would put a hook into every
   * tab of the browser, also into the hoster's own.
   */
  private async listen({ page, hears }: Tab): Promise<void> {
    try {
      for (;;) for (const [key, kind, data, more] of await page.evaluate(() => (globalThis as unknown as Sockets).cbNext())) hears.get(key)?.(kind, data, more)
    } catch { /* the tab is gone, which its own event tells */ }
  }

  private async tidy(place: Place): Promise<void> {
    if (place.tabs.size <= MAX_TABS) return
    const tabs = await Promise.all([...place.tabs.values()].map(t => t.catch(() => null)))
    const free = tabs.filter((t): t is Tab => t !== null && !t.busy && Date.now() - t.usedMs > 5_000).sort((a, b) => a.usedMs - b.usedMs)
    await Promise.all(free.slice(0, place.tabs.size - MAX_TABS).map(t => t.page.close().catch(() => {})))
  }

  private async inTab<T>(world: World, origin: string, work: (tab: Tab) => Promise<T>): Promise<T> {
    const tab = await this.tab(world, origin)
    tab.busy++
    tab.usedMs = Date.now()
    try { return await work(tab) } finally { tab.busy-- }
  }

  /** What cannot pass the proxy is checked by name before, and by address after. */
  private async checkBefore(place: Place, url: string): Promise<void> {
    if (!place.direct) return
    await this.options.guard.assertAllowed(url, { websocket: /^ws/i.test(url) }).catch(() => { throw new NoAnswer('private-address') })
  }
  private async checkAfter(place: Place, response: Response): Promise<void> {
    if (!place.direct) return
    await this.checkBefore(place, response.url())
    const at = await response.serverAddr().catch(() => null)
    if (at && !isPublicAddress(at.ipAddress) && !this.options.guard.allowsPrivate(response.url())) throw new NoAnswer('private-address')
  }

  private async failure(url: string): Promise<NoAnswer> { return new NoAnswer((await this.proxy)?.failure(url) ?? 'unreachable') }

  // ---- Documents ----

  /** Opens `url` in a tab as if followed or submitted at `from`, and takes what the site sends for it. */
  document(world: World, asked: { url: string; method: string; type: string; body: Uint8Array | null; from: string }): Promise<Got> {
    return this.lasting(asked.method, use => this.open(world, asked, use))
  }

  private async open(world: World, { url, method, type, body, from }: Parameters<SiteBrowser['document']>[1], use: (page: Page) => Page): Promise<Got> {
    const place = await this.place(world)
    await this.checkBefore(place, url)
    const page = use(this.idle(place) ?? await this.fresh(place))
    let phase: 'empty' | 'go' | 'held' | 'free' | 'left' = 'empty'
    let open: () => void = () => {}
    let gate = new Promise<void>(resolve => { open = resolve })
    // The copies run the page. Here its scripts get to load or send something only if the site checks its visitor.
    const pass = async (route: Route): Promise<void> => {
      if (isMain(route.request(), page)) {
        if (phase === 'empty') return route.fulfill({ contentType: 'text/html;charset=utf-8', body: EMPTY })
        if (phase === 'go') { phase = 'held'; return route.continue() }
      } else if (phase !== 'free') await gate
      return phase === 'free' ? route.continue() : route.abort()
    }
    const held = (route: Route): Promise<void> => pass(route).catch(() => {})
    const landed: Array<Response | null> = []
    let wake: () => void = () => {}
    const onResponse = (r: Response): void => {
      if (phase === 'empty' || phase === 'left' || !isMain(r.request(), page) || isRedirect(r)) return
      // Past the check: what comes now is the page again.
      if (phase === 'free') { phase = 'held'; gate = new Promise<void>(resolve => { open = resolve }) }
      landed.push(r)
      wake()
    }
    const onFailed = (r: Request): void => { if (phase !== 'empty' && isMain(r, page) && !landed.length) { landed.push(null); wake() } }
    const next = async (ms: number): Promise<Response | null | undefined> => {
      if (!landed.length) {
        let timer: NodeJS.Timeout | undefined
        await new Promise<void>(resolve => { wake = resolve; timer = setTimeout(resolve, ms) })
        clearTimeout(timer)
      }
      return landed.shift()
    }
    let stays = false
    try {
      await page.route('**/*', held)
      page.on('response', onResponse)
      page.on('requestfailed', onFailed)
      if (!body && method === 'GET' && bare(from) === bare(url)) {
        phase = 'go'
        void page.goto(url, { waitUntil: 'commit', timeout: TIMEOUT_MS }).catch(() => {})
      } else {
        await page.goto(from, { waitUntil: 'commit' })
        phase = 'go'
        await page.evaluate(follow, { url, method, type, body: body ? Buffer.from(body).toString('base64') : '' }).catch(() => {})
      }
      let response = await next(TIMEOUT_MS)
      if (response === undefined) throw new NoAnswer('too-slow')
      if (!response) throw await this.failure(url)
      let got = await this.taken(place, response)
      for (const until = Date.now() + CHECK_MS; isCheck(got) && Date.now() < until;) {
        phase = 'free'
        open()
        response = (await next(until - Date.now())) ?? null
        if (response) got = await this.taken(place, response)
      }
      // Whatever the site asks for can be answered in the window.
      stays = isCheck(got) && !this.headless
      if (stays) this.emit('check', got.url)
      return got
    } finally {
      page.off('response', onResponse)
      page.off('requestfailed', onFailed)
      if (!stays) {
        phase = 'left'
        open()
        void this.leave(place, page, held)
      }
    }
  }

  private async leave(place: Place, page: Page, held: (route: Route) => Promise<void>): Promise<void> {
    try {
      await page.goto('about:blank')
      await page.unroute('**/*', held)
      if (place.idle.length < MAX_IDLE) place.idle.push(page)
      else await page.close()
    } catch { await page.close().catch(() => {}) }
  }

  private async taken(place: Place, response: Response): Promise<Got> {
    await this.checkAfter(place, response)
    const headers = await response.allHeaders().catch(() => response.headers())
    // Downloads and empty answers have no contents here.
    const bytes = await response.body().catch(() => Buffer.alloc(0))
    if (bytes.length > MAX_BYTES) throw new NoAnswer('too-large')
    return { status: response.status(), headers, url: response.url(), bytes: asSent(new Uint8Array(bytes), headers['content-type']) }
  }

  // ---- What a page asks for ----

  ask(world: World, ask: Ask): Promise<Got> {
    return this.lasting(ask.method, use => this.send(world, ask, use))
  }

  private async send(world: World, ask: Ask, use: (page: Page) => Page): Promise<Got> {
    const place = await this.place(world)
    await this.checkBefore(place, ask.url)
    return this.inTab(world, new URL(ask.from).origin, async tab => {
      const page = use(tab.page)
      const url = bare(ask.url)
      const key = `f${++this.count}`
      let raw: Response | undefined
      let seen: (r: Response) => void = () => {}
      const answered = new Promise<Response>(resolve => { seen = resolve })
      // The browser tells of it before the page's own code hears, so this is only for the odd case.
      const response = (): Promise<Response> => soon(answered, 5_000)
      const watches = ask.forTag || place.direct || (/^(?:GET|HEAD)$/.test(ask.method) && ask.mode === 'cors')
      const onResponse = (r: Response): void => {
        const first = firstOf(r.request())
        if (isRedirect(r) || bare(first.url()) !== url || first.method() !== ask.method || this.claimed.has(first)) return
        this.claimed.add(first)
        page.off('response', onResponse)
        raw = r
        seen(r)
      }
      if (watches) page.on('response', onResponse)
      const parts = partsOf(tab, key)
      try {
        const got = await page.evaluate(fetchHere, {
          key, url, method: ask.method, headers: ask.headers, body: ask.body ? Buffer.from(ask.body).toString('base64') : null, mode: ask.mode, credentials: ask.credentials,
          referrer: ask.from, timeoutMs: TIMEOUT_MS, max: MAX_BYTES,
        })
        if ('error' in got) throw got.error === 'large' ? new NoAnswer('too-large') : got.error === 'slow' ? new NoAnswer('too-slow') : await this.failure(url)
        if (place.direct) await this.checkAfter(place, await response())
        if (got.type === 'opaque') {
          const none = new Uint8Array(0)
          if (!ask.forTag) return { status: 200, headers: {}, url, bytes: none, opaque: true }
          const r = await response()
          const headers = await soon(r.allHeaders(), 2_000).catch(() => r.headers())
          // Chrome keeps some answers from other sites to itself, and then may never say that they ended.
          const usual = /^(?:image|audio|video|font)\/|css|javascript/i.test(headers['content-type'] ?? '')
          return { status: r.status(), headers, url: r.url(), bytes: asSent(new Uint8Array(await soon(r.body(), usual ? TIMEOUT_MS : 2_000).catch(() => none)), headers['content-type']), opaque: true, forAll: headers[FOR_ALL] === '*' }
        }
        const { status, headers, stream } = got
        if (stream) {
          tab.busy++
          parts.whenOver(() => { tab.busy-- })
          return { status, headers, url: got.url, bytes: new Uint8Array(0), stream: parts }
        }
        parts.end()
        return { status, headers, url: got.url, bytes: new Uint8Array(Buffer.from(got.body, 'base64')), forAll: raw?.headers()[FOR_ALL] === '*' }
      } catch (err) {
        parts.end()
        if (err instanceof NoAnswer) throw err
        throw new NoAnswer('unreachable')
      } finally { page.off('response', onResponse) }
    })
  }

  socket(world: World, url: string, protocols: string[], from: string): SiteSocket {
    const key = `w${++this.count}`
    let tab: Tab | null = null
    const over = (): void => { if (tab?.hears.delete(key)) tab.busy-- }
    const socket = new SiteSocket(url, () => {
      void tab?.page.evaluate(k => { (globalThis as unknown as Sockets).cbSockets?.[k]?.close() }, key).catch(() => {})
      over()
    })
    void (async () => {
      await this.checkBefore(await this.place(world), url)
      const at = await this.tab(world, new URL(from).origin)
      tab = at
      at.busy++
      at.hears.set(key, (kind, data, more) => {
        if (kind === 'open') {
          socket.opened(data, (text, binary) => {
            void at.page.evaluate(sendHere, { key, text, binary }).catch(() => {})
          })
        } else if (kind === 'close') {
          over()
          socket.ended(Number(data) || 1006, more)
        } else socket.emit('message', new Uint8Array(Buffer.from(data, 'base64')), kind === 'binary')
      })
      await at.page.evaluate(connectHere, { key, url, protocols })
    })().catch(() => { over(); socket.ended(1006, '') })
    return socket
  }

  // ---- Cookies and storage ----

  async cookies(world: World, url: string): Promise<BrowserCookie[]> {
    return (await (await this.place(world)).context.cookies(url)) as BrowserCookie[]
  }

  /** As the page's own script would. The browser refuses what a script may not write. */
  async writeCookie(world: World, header: string, url: string): Promise<void> {
    await this.inTab(world, new URL(url).origin, ({ page }) => page.evaluate(([value, at]) => {
      history.replaceState(null, '', at)
      document.cookie = value
    }, [header, url]))
  }

  /** What the hoster's own pages of this origin keep. */
  async storage(world: World, origin: string): Promise<{ local: Record<string, string>; session: Record<string, string> }> {
    const { context } = await this.place(world)
    const local = await this.inTab(world, origin, ({ page }) => page.evaluate(() => ({ ...localStorage })))
    const open = context.pages().filter(p => URL.canParse(p.url()) && new URL(p.url()).origin === origin)
    const sessions = await Promise.all(open.map(p => p.evaluate(() => ({ ...sessionStorage })).catch(() => ({}))))
    return { local, session: Object.assign({}, ...sessions) as Record<string, string> }
  }

  async close(): Promise<void> {
    this.closed = true
    const personal = this.options.cdp ? null : await this.places.get('personal')?.catch(() => null)
    const attached = await this.attached?.catch(() => null)
    // The hoster's Chrome goes on without what was opened in it.
    if (attached) {
      for (const p of this.places.values()) {
        await p.then(async ({ context, direct, pages }) => { await (direct ? Promise.all([...pages].map(page => page.close())) : context.close()) }).catch(() => {})
      }
    }
    await Promise.all([
      personal?.context.close().catch(() => {}),
      attached?.close().catch(() => {}), // only disconnects
      this.running?.then(b => b.close()).catch(() => {}),
    ])
    ;(await this.proxy)?.close()
  }
}

/** A page that looks into who is asking, and goes on to the real one by itself. */
const isCheck = ({ status, headers, bytes }: Got): boolean =>
  CHECK_STATUS.has(status) && /html/i.test(headers['content-type'] ?? '') && /<script/i.test(Buffer.from(bytes).toString('latin1'))

function partsOf(tab: Tab, key: string): AsyncIterable<Uint8Array> & { end(): void; whenOver(go: () => void): void } {
  const parts: Uint8Array[] = []
  let done = false
  let wake: () => void = () => {}
  let after: () => void = () => {}
  const end = (): void => {
    if (!tab.hears.delete(key)) return
    done = true
    wake()
    after()
  }
  tab.hears.set(key, (kind, data) => {
    if (kind !== 'part') return end()
    parts.push(new Uint8Array(Buffer.from(data, 'base64')))
    wake()
  })
  return {
    end,
    whenOver: go => { if (done) go(); else after = go },
    async *[Symbol.asyncIterator]() {
      try {
        for (;;) {
          while (parts.length) yield parts.shift()!
          if (done) return
          await new Promise<void>(resolve => { wake = resolve })
        }
      } finally {
        if (!done) void tab.page.evaluate(k => { (globalThis as unknown as Sockets).cbStreams?.[k]?.abort() }, key).catch(() => {})
        end()
      }
    },
  }
}

// ---- Run inside the browser: these see nothing of this file ----

interface Sockets {
  cbSockets?: Record<string, WebSocket>
  cbStreams?: Record<string, AbortController>
  cbTell(key: string, kind: string, data: string, more?: string): void
  /** Everything told since the last time, once there is something. */
  cbNext(): Promise<Told[]>
}
type Told = [key: string, kind: string, data: string, more: string]

function prepareHere(): void {
  const world = globalThis as unknown as Sockets
  let told: Told[] = []
  let wake: () => void = () => {}
  world.cbTell = (key, kind, data, more = '') => { told.push([key, kind, data, more]); wake() }
  world.cbNext = async () => {
    if (!told.length) await new Promise<void>(resolve => { wake = resolve })
    const all = told
    told = []
    return all
  }
}

async function follow({ url, method, type, body }: { url: string; method: string; type: string; body: string }): Promise<void> {
  if (method === 'GET') return location.assign(url)
  const bytes = Uint8Array.from(atob(body), c => c.charCodeAt(0))
  const form = document.body.appendChild(document.createElement('form'))
  form.method = 'post'
  form.action = url
  form.enctype = /^multipart/i.test(type) ? 'multipart/form-data' : /^text\/plain/i.test(type) ? 'text/plain' : 'application/x-www-form-urlencoded'
  const add = (name: string, value: string): HTMLInputElement => {
    const input = form.appendChild(document.createElement('input'))
    input.type = 'hidden'
    input.name = name
    input.value = value
    return input
  }
  if (form.enctype === 'text/plain') {
    for (const line of new TextDecoder().decode(bytes).split('\r\n').filter(Boolean)) add(line.split('=')[0], line.split('=').slice(1).join('='))
  } else if (bytes.length) {
    for (const [name, value] of await new Response(bytes, { headers: { 'content-type': type || form.enctype } }).formData()) {
      if (typeof value === 'string') { add(name, value); continue }
      const input = add(name, '')
      input.type = 'file'
      const files = new DataTransfer()
      if (value.name || value.size) files.items.add(value)
      input.files = files.files
    }
  }
  HTMLFormElement.prototype.submit.call(form)
}

type Fetched = { error: string } | { type: string; status: number; url: string; headers: Record<string, string>; body: string; stream: boolean }

async function soon<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined
  const late = new Promise<never>((_, no) => { timer = setTimeout(() => no(new NoAnswer('unreachable')), ms) })
  try { return await Promise.race([work, late]) } finally { clearTimeout(timer) }
}

async function fetchHere({ key, url, method, headers, body, mode, credentials, referrer, timeoutMs, max }: {
  key: string; url: string; method: string; headers: Record<string, string>; body: string | null; mode: RequestMode; credentials: RequestCredentials; referrer: string; timeoutMs: number; max: number
}): Promise<Fetched> {
  const world = globalThis as unknown as Sockets
  const encode = (data: Blob): Promise<string> => new Promise(resolve => {
    const reader = new FileReader()
    reader.onload = () => { const text = String(reader.result); resolve(text.slice(text.indexOf(',') + 1)) }
    reader.onerror = () => resolve('')
    reader.readAsDataURL(data)
  })
  const stop = new AbortController()
  const timer = setTimeout(() => stop.abort(), timeoutMs)
  try {
    const response = await fetch(url, {
      method, headers, mode, credentials, referrer, signal: stop.signal, ...(body === null ? {} : { body: Uint8Array.from(atob(body), c => c.charCodeAt(0)) }),
    })
    const got = { type: response.type, status: response.status, url: response.url, headers: Object.fromEntries(response.headers), body: '', stream: false }
    if (response.type === 'opaque' || !response.body) { clearTimeout(timer); return got }
    const reader = response.body.getReader()
    if (/^text\/event-stream/i.test(got.headers['content-type'] ?? '')) {
      clearTimeout(timer)
      ;(world.cbStreams ??= {})[key] = stop
      void (async () => {
        try {
          for (let part = await reader.read(); !part.done; part = await reader.read()) world.cbTell(key, 'part', await encode(new Blob([part.value])))
        } catch { /* the site hung up */ }
        delete world.cbStreams![key]
        world.cbTell(key, 'end', '')
      })()
      return { ...got, stream: true }
    }
    const parts: Uint8Array<ArrayBuffer>[] = []
    let total = 0
    for (let part = await reader.read(); !part.done; part = await reader.read()) {
      total += part.value.byteLength
      if (total > max) { stop.abort(); return { error: 'large' } }
      parts.push(part.value as Uint8Array<ArrayBuffer>)
    }
    clearTimeout(timer)
    return { ...got, body: total ? await encode(new Blob(parts)) : '' }
  } catch { return { error: stop.signal.aborted ? 'slow' : 'failed' } }
}

function connectHere({ key, url, protocols }: { key: string; url: string; protocols: string[] }): void {
  const world = globalThis as unknown as Sockets
  const socket = new WebSocket(url, protocols)
  socket.binaryType = 'arraybuffer'
  ;(world.cbSockets ??= {})[key] = socket
  const encode = (bytes: Uint8Array): string => { let s = ''; for (let i = 0; i < bytes.length; i += 8192) s += String.fromCharCode(...bytes.subarray(i, i + 8192)); return btoa(s) }
  socket.onopen = () => world.cbTell(key, 'open', socket.protocol)
  socket.onmessage = e => (typeof e.data === 'string' ? world.cbTell(key, 'text', encode(new TextEncoder().encode(e.data))) : world.cbTell(key, 'binary', encode(new Uint8Array(e.data as ArrayBuffer))))
  socket.onclose = e => { delete world.cbSockets![key]; world.cbTell(key, 'close', String(e.code), e.reason) }
}

function sendHere({ key, text, binary }: { key: string; text: string; binary: boolean }): void {
  const bytes = Uint8Array.from(atob(text), c => c.charCodeAt(0))
  ;(globalThis as unknown as Sockets).cbSockets?.[key]?.send(binary ? bytes : new TextDecoder().decode(bytes))
}
