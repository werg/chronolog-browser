// SPDX-License-Identifier: MIT
// Runs inside the sealed sandbox before the site's own scripts. The sandbox has no network and no
// storage: this gives the page its address, clock, requests, sockets and images, all through one
// port to the view outside, and turns what the person does into anchored actions.
//
// Compiled to one self-contained script and written into the frame.
import type { Anchor, Cover, DocumentHead, PageOp, Pointer, Px, Sum, View } from '../types.js'
import { aboutCookies, refuses } from '../shared/consent.js'
import { parsePrice, parseRating } from '../shared/board.js'
import { compileSharedLensesCss, type LensActionGuard, type LensBadgeRule, type SharedLens } from '../shared/lenses.js'
import { applyCanvasFrames, morphElement, type CanvasFrame, type MorphElement, type MorphRoot } from '../shared/morph.js'
import { digest } from '../shared/requests.js'
import { rewriteHtml } from '../rewriter/html-rewriter.js'
import { rewriteJsDetailed } from '../rewriter/js-rewriter.js'
import { CRUFT_CSS, CRUFT_SELECTOR, WALL_SELECTOR, isCruftInline, isCruftMarkup, isCruftPixel, isCruftUrl } from '../rewriter/ux.js'

interface Start {
  t: 'document'
  page: { id: string; seed: number; now: number }
  head: DocumentHead
  html: string
  blobs: Array<[hash: string, type: string, bytes: ArrayBuffer]>
  /** This script's own frame markup, for embedded documents. */
  boot: string
  frame: number[]
  /** No scripts but this one. */
  still?: boolean
  /** Live Host DOM Mirror mode: static DOM patched from host, inputs forwarded to host. */
  mirror?: boolean
  secretSelectors: string[]
}
interface Place { x: number; y: number; scrolls: Array<[Anchor, number, number]>; focus: Anchor | null; selection: [number, number] | null }
type Message = { t: string } & Record<string, any>
type Bag = Record<PropertyKey, any>

;(function () {
  const win = window as unknown as Bag
  if (win.__cb_ready) return
  Object.defineProperty(win, '__cb_ready', { value: true })
  const realSetTimeout = window.setTimeout.bind(window)
  const realClearTimeout = window.clearTimeout.bind(window)
  const realAdd = EventTarget.prototype.addEventListener
  const realFetch = window.fetch.bind(window)
  const { apply } = Reflect
  const DAY_ZERO = performance.now()

  const onStart = (event: MessageEvent): void => {
    if (!event.isTrusted || event.data !== 'cb-port' || !event.ports[0]) return
    event.stopImmediatePropagation()
    window.removeEventListener('message', onStart, true)
    const port = event.ports[0]
    port.onmessage = ({ data }) => {
      if (data.t !== 'document') return
      port.onmessage = null
      run(port, data as Start)
    }
  }
  window.addEventListener('message', onStart, true)

  function run(port: MessagePort, start: Start): void {
    const { page, head, frame } = start
    const post = (m: Message, transfer: Transferable[] = []): void => port.postMessage(m, transfer)
    let nextId = 1
    const pending = new Map<number, (m: Message) => void>()
    const ask = (m: Message, transfer: Transferable[] = []): Promise<Message> => new Promise(resolve => {
      const id = nextId++
      pending.set(id, resolve)
      post({ ...m, id }, transfer)
    })

    // ---- Address ----
    let here = new URL(head.url)
    const baseOf = (): string => document.baseURI.startsWith('about:') ? here.href : document.baseURI
    const absolute = (raw: unknown, base = baseOf()): string => {
      try { return new URL(String(raw), base).href } catch { return String(raw) }
    }
    const isWeb = (url: string): boolean => /^https?:/i.test(url)
    const cruftUrl = (url: string): boolean => isCruftUrl(url, here.href)
    const cruftPixel = (url: string): boolean => isCruftPixel(url, here.href)
    const cruftInline = (code: string): boolean => isCruftInline(code, here.href)

    // ---- Which action is the cause of what runs now ----
    let op: string | null = null
    /** The action is this person's own; copies that repeat it do not submit or navigate. */
    let mine = false
    const within = <T>(id: string | null, own: boolean, fn: () => T): T => {
      const before = [op, mine] as const
      op = id
      mine = own
      try { return fn() } finally { [op, mine] = before }
    }
    const realThen = Promise.prototype.then
    Promise.prototype.then = function (this: Promise<unknown>, ok?: any, bad?: any) {
      const id = op
      const own = mine
      const wrap = (fn: unknown): any => (id && typeof fn === 'function' ? (v: unknown) => within(id, own, () => fn(v)) : fn)
      return realThen.call(this, wrap(ok), wrap(bad))
    } as typeof realThen
    const timed = (real: typeof setTimeout) => (fn: unknown, delay?: number, ...args: unknown[]): number => {
      const id = op
      const own = mine
      if (typeof fn === 'string') fn = new Function(win.__cb_rw(fn) as string)
      return real(id && (Number(delay) || 0) <= 1000 ? () => within(id, own, () => (fn as (...a: unknown[]) => void)(...args)) : (fn as TimerHandler), delay, ...args) as unknown as number
    }
    win.setTimeout = timed(realSetTimeout)
    win.setInterval = timed(window.setInterval.bind(window))

    // ---- The same first moment and the same chance for every copy, so that they start out alike ----
    const RealDate = Date
    const now = (): number => Math.floor(page.now + performance.now() - DAY_ZERO)
    const SharedDate = function (this: unknown, ...args: unknown[]): unknown {
      if (!new.target) return new RealDate(now()).toString()
      return Reflect.construct(RealDate, args.length ? args : [now()], new.target)
    } as unknown as DateConstructor
    Object.defineProperties(SharedDate, Object.getOwnPropertyDescriptors(RealDate))
    SharedDate.now = now
    Object.defineProperty(RealDate.prototype, 'constructor', { value: SharedDate, configurable: true, writable: true })
    win.Date = SharedDate
    const chance = (seed: number) => (): number => {
      seed = (seed + 0x6d2b79f5) | 0
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296
    }
    const mixed = page.seed + frame.reduce((n, i) => n * 31 + i + 1, 0)
    Math.random = chance(mixed)
    const bytesOf = chance(mixed + 1)
    // Not secret here: every copy has to draw the same identifiers, and all of them see the page anyway.
    crypto.getRandomValues = (<T extends ArrayBufferView>(array: T): T => {
      const view = new Uint8Array(array.buffer, array.byteOffset, array.byteLength)
      for (let i = 0; i < view.length; i++) view[i] = bytesOf() * 256
      return array
    }) as typeof crypto.getRandomValues
    if ('randomUUID' in crypto) {
      crypto.randomUUID = () => {
        const b = crypto.getRandomValues(new Uint8Array(16))
        b[6] = (b[6] & 15) | 64
        b[8] = (b[8] & 63) | 128
        const h = Array.from(b, x => x.toString(16).padStart(2, '0')).join('')
        return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`
      }
    }

    // ---- Navigation ----
    /** `submission` carries a form's body. */
    const open = (url: string, submission?: { method: string; type: string; body: ArrayBuffer }, newTab = false): void => {
      if (!isWeb(url)) return
      if (op && !mine) return
      post({ t: 'open', url, op, auto: !op, top: !frame.length, ...(newTab ? { newTab: true } : {}), ...submission })
    }
    const sameDocument = (url: string): boolean => url.includes('#') && url.split('#')[0] === here.href.split('#')[0]
    interface Entry { url: string; state: unknown }
    const entries: Entry[] = [{ url: here.href, state: null }]
    let at = 0
    const moved = (): void => post({ t: 'moved', url: here.href, title: document.title, back: at > 0, forward: at < entries.length - 1 })
    const toHash = (url: string): void => {
      const oldURL = here.href
      if (url === oldURL) return void scrollToHash()
      here = new URL(url)
      entries.splice(++at, Infinity, { url, state: null })
      moved()
      window.dispatchEvent(new HashChangeEvent('hashchange', { oldURL, newURL: url }))
      scrollToHash()
    }
    const scrollToHash = (): void => {
      const id = decodeURIComponent(here.hash.slice(1))
      if (id) (document.getElementById(id) ?? document.getElementsByName(id)[0])?.scrollIntoView()
    }
    const go = (raw: unknown, newTab = false): void => {
      const text = String(raw)
      if (/^javascript:/i.test(text)) return void (0, eval)(win.__cb_rw(decodeURIComponent(text.slice(11))))
      const url = absolute(text)
      if (!newTab && sameDocument(url)) toHash(url)
      else open(url, undefined, newTab)
    }
    const travel = (by: number): void => {
      if (!by) return open(here.href)
      const next = entries[at + by]
      if (!next) return
      at += by
      const oldURL = here.href
      here = new URL(next.url)
      moved()
      realSetTimeout(() => {
        window.dispatchEvent(new PopStateEvent('popstate', { state: next.state }))
        if (oldURL.split('#')[0] === here.href.split('#')[0] && oldURL !== here.href) window.dispatchEvent(new HashChangeEvent('hashchange', { oldURL, newURL: here.href }))
      }, 0)
    }
    const put = (replace: boolean) => (state: unknown, _title?: string, url?: string | URL | null): void => {
      if (url !== undefined && url !== null) {
        const next = new URL(absolute(url, baseOf()))
        if (next.origin !== here.origin) throw new DOMException('A history state object with a different origin cannot be created', 'SecurityError')
        here = next
      }
      const entry = { url: here.href, state: state === undefined ? null : structuredClone(state) }
      if (replace) entries[at] = entry
      else entries.splice(++at, Infinity, entry)
      moved()
    }
    Object.defineProperties(History.prototype, {
      pushState: { value: put(false), configurable: true, writable: true },
      replaceState: { value: put(true), configurable: true, writable: true },
      back: { value: () => travel(-1), configurable: true },
      forward: { value: () => travel(1), configurable: true },
      go: { value: (n?: number) => travel(Number(n) || 0), configurable: true },
      state: { get: () => entries[at].state, configurable: true },
      length: { get: () => entries.length, configurable: true },
    })

    const address: Bag = {
      assign: go, replace: go, reload: () => open(here.href), toString: () => here.href,
      get href() { return here.href }, set href(v: unknown) { go(v) },
      get origin() { return here.origin }, ancestorOrigins: { length: 0 },
    }
    for (const part of ['protocol', 'host', 'hostname', 'port', 'pathname', 'search', 'hash'] as const) {
      Object.defineProperty(address, part, {
        enumerable: true, get: () => here[part],
        set: (v: unknown) => { const u = new URL(here.href); u[part] = String(v); go(u.href) },
      })
    }
    Object.defineProperty(address, Symbol.toPrimitive, { value: () => here.href })

    // ---- What rewritten scripts call (see rewriter/js-rewriter.ts) ----
    const isTop = !frame.length
    const guarded = (obj: unknown, key: PropertyKey): boolean => (obj === window || obj === document) && key === 'location'
    const read = (obj: any, key: PropertyKey, receiver?: unknown): unknown => {
      if (guarded(obj, key)) return address
      if (obj === window && (key === 'top' || key === 'parent') && isTop) return window
      return arguments.length > 2 ? Reflect.get(obj, key, receiver) : obj[key] // unguarded: reading from null must throw as the original would
    }
    const write = (obj: any, key: PropertyKey, value: unknown): unknown => {
      if (guarded(obj, key)) go(value)
      else obj[key] = value
      return value
    }
    const KEYS = ['location', 'top', 'parent']
    const source = (code: unknown): unknown => typeof code === 'string' ? rewriteJsDetailed(code, { baseUrl: baseOf() }).code : code
    const define = (name: string, value: unknown): void => { Object.defineProperty(win, name, { value, configurable: true }) }
    // Trackers the rewriter left out still get called by leftover page code. These keep that code going.
    const noop = (): void => {}
    const stub = (name: string, value: unknown): void => { if (win[name] == null) win[name] = value }
    stub('gtag', noop)
    stub('ga', Object.assign(noop, { getAll: () => [], create: noop, loaded: true }))
    stub('fbq', noop)
    stub('_fbq', noop)
    stub('_gaq', [])
    stub('hj', noop)
    stub('FS', { identify: noop, event: noop, shutdown: noop })
    stub('dataLayer', [])
    stub('googletag', { cmd: [], defineSlot: () => ({ addService() { return this } }), display: noop, enableServices: noop, pubads: () => ({ enableSingleRequest: noop, collapseEmptyDivs: noop, addEventListener: noop }) })
    stub('analytics', { track: noop, page: noop, identify: noop, load: noop, ready: (fn: () => void) => fn?.(), buffer: [], echoClient: null, checkForAdBlocker: false, data: null })
    const consentOk = {
      initialize: noop, toggle: noop, LoadBanner: noop, Close: noop,
      Init: noop, AllowAll: noop, RejectAll: noop, TriggerGoogleAnalyticsEvent: noop,
      addScript: noop, addScriptElement: noop,
      getAckTermsNeeded: () => false, getGeoCountry: () => '', getVersion: () => '',
      IsAlertBoxClosed: () => true, IsAlertBoxClosedAndValid: () => true,
    }
    stub('OneTrust', consentOk)
    stub('Optanon', consentOk)
    stub('OnetrustActiveGroups', ',C0001,')
    stub('Cookiebot', { consent: { necessary: true, preferences: false, statistics: false, marketing: false }, consented: true, declined: false, hasResponse: true, runScripts: noop, show: noop, hide: noop, renew: noop })
    stub('__tcfapi', (_cmd: unknown, _v: unknown, cb?: (v: unknown, ok: boolean) => void) => cb?.({ gdprApplies: false, eventStatus: 'tcloaded', cmpStatus: 'loaded', purpose: { consents: {} } }, true))
    const wbd = (win.WBD && typeof win.WBD === 'object' ? win.WBD : {}) as Bag
    if (wbd.UserConsent == null) wbd.UserConsent = consentOk
    win.WBD = wbd
    if (win.Notification) {
      try { win.Notification.requestPermission = () => Promise.resolve('denied') } catch { /* the browser keeps its own */ }
    }
    // Payments, captchas, paywalls and A/B tools are left out of the share. Leftover page code still calls them.
    const captcha = {
      ready: (fn?: () => void) => fn?.(), render: () => 0, execute: () => Promise.resolve(''),
      reset: noop, getResponse: () => '', getPageId: () => '',
    }
    stub('grecaptcha', Object.assign(captcha, { enterprise: captcha }))
    stub('hcaptcha', captcha)
    stub('turnstile', { render: () => '0', execute: noop, reset: noop, remove: noop, getResponse: () => '' })
    stub('Stripe', () => ({
      elements: () => ({ create: () => ({ mount: noop, unmount: noop, destroy: noop, on: noop, update: noop }), getElement: () => null }),
      createToken: () => Promise.resolve({}), createPaymentMethod: () => Promise.resolve({}), confirmCardPayment: () => Promise.resolve({}),
    }))
    stub('tp', { push: noop, experience: { init: noop }, pianoId: { init: noop } })
    stub('optimizely', { push: noop, get: () => null })
    // Flag fetches, login prompts and leftover consent waiters are left out of the share.
    const didomiReady = [] as Array<(api?: unknown) => void>
    didomiReady.push = ((fn: (api?: unknown) => void) => { try { fn(win.Didomi) } catch { /* leftover page code */ } return didomiReady.length }) as typeof didomiReady.push
    stub('didomiOnReady', didomiReady)
    stub('Didomi', {
      notice: { isVisible: () => false, hide: noop, show: noop },
      isConsentRequired: () => false,
      getUserConsentStatusForPurpose: () => true,
      getUserStatus: () => ({ purposes: { consent: { enabled: [] as string[] } } }),
      on: noop, off: noop,
    })
    const google = (win.google && typeof win.google === 'object' ? win.google : {}) as Bag
    const accounts = (google.accounts && typeof google.accounts === 'object' ? google.accounts : {}) as Bag
    if (accounts.id == null) accounts.id = { initialize: noop, prompt: noop, renderButton: noop, disableAutoSelect: noop, cancel: noop }
    google.accounts = accounts
    win.google = google
    if (win.__eppoConfig == null) win.__eppoConfig = {}
    stub('__setEppoConfig', (value: unknown) => { win.__eppoConfig = value ?? {} })
    stub('LDClient', { initialize: () => ({ waitUntilReady: () => Promise.resolve(), variation: (_key: unknown, fallback: unknown) => fallback, on: noop }) })
    const hideOne = (node: Element): void => {
      if (!node.matches(CRUFT_SELECTOR) && !isCruftMarkup(node.tagName, name => node.getAttribute(name))) return
      node.setAttribute('hidden', '')
      if (node instanceof HTMLElement || node instanceof SVGElement) node.style.setProperty('display', 'none', 'important')
    }
    const wallUp = (): boolean => !!document.querySelector(WALL_SELECTOR)
    const extraHides = new Map<string, 'hide' | 'blur'>()
    const unlockWall = (): void => {
      const html = document.documentElement
      const body = document.body
      if (!body || (html.style.overflow !== 'hidden' && body.style.overflow !== 'hidden' && body.style.height !== '100vh')) return
      // Last, since it searches the whole page, and this runs at every change of it.
      if (!extraHides.size && !wallUp()) return
      if (html.style.overflow === 'hidden') html.style.removeProperty('overflow')
      if (body.style.overflow === 'hidden') body.style.removeProperty('overflow')
      if (body.style.height === '100vh') {
        body.style.removeProperty('height')
        if (body.style.position === 'static') body.style.removeProperty('position')
      }
    }
    const contentRoot = (node: Element): boolean => {
      const tag = node.tagName.toLowerCase()
      return tag === 'html' || tag === 'body' || tag === 'article' || tag === 'main' || node.getAttribute('role') === 'main'
    }
    /** What was hidden or blurred for a selector, and how it was before. */
    const taken = new Map<string, Map<Element, { hidden: boolean; display: string; priority: string; filter: string; filterPriority: string }>>()
    const hideSelector = (selector: string, mode: 'hide' | 'blur'): void => {
      let known = taken.get(selector)
      if (!known) taken.set(selector, known = new Map())
      try {
        for (const node of document.querySelectorAll(selector)) {
          if (contentRoot(node)) continue
          const style = node instanceof HTMLElement || node instanceof SVGElement ? node.style : null
          if (!known.has(node)) {
            known.set(node, {
              hidden: node.hasAttribute('hidden'),
              display: style?.getPropertyValue('display') ?? '',
              priority: style?.getPropertyPriority('display') ?? '',
              filter: style?.getPropertyValue('filter') ?? '',
              filterPriority: style?.getPropertyPriority('filter') ?? '',
            })
          }
          if (mode === 'blur') {
            style?.setProperty('filter', 'blur(12px)', 'important')
          } else {
            node.setAttribute('hidden', '')
            style?.setProperty('display', 'none', 'important')
          }
        }
      } catch { /* not a selector this browser reads */ }
    }
    const setHides = (items: Array<string | { selector: string; mode?: 'hide' | 'blur' }>): void => {
      const next = new Map<string, 'hide' | 'blur'>()
      for (const item of items) {
        if (typeof item === 'string') next.set(item, 'hide')
        else if (item?.selector) next.set(item.selector, item.mode === 'blur' ? 'blur' : 'hide')
      }
      for (const [old, oldMode] of extraHides) {
        if (next.get(old) === oldMode) continue
        extraHides.delete(old)
        for (const [node, was] of taken.get(old) ?? []) {
          if (!was.hidden) node.removeAttribute('hidden')
          const { style } = node as HTMLElement
          if (was.display) style.setProperty('display', was.display, was.priority)
          else style.removeProperty('display')
          if (was.filter) style.setProperty('filter', was.filter, was.filterPriority)
          else style.removeProperty('filter')
        }
        taken.delete(old)
      }
      for (const [selector, mode] of next) extraHides.set(selector, mode)
      if (!extraHides.size) document.getElementById('cb-hide')?.remove()
      applyHides()
      look()
    }
    // ---- Shared Multiplayer Web Lenses ----
    let activeLenses: SharedLens[] = []
    let activeGuards: LensActionGuard[] = []
    let activeBadges: LensBadgeRule[] = []
    let guardSeq = 1
    const pendingGuards = new Map<string, { target: Element; eventType: string }>()
    let bypassGuardTarget: Element | null = null
    const applyLensBadges = (): void => {
      for (const old of document.querySelectorAll('[data-cb-lens-badge="1"]')) old.remove()
      if (!activeBadges.length) return
      for (const rule of activeBadges) {
        let matched: NodeListOf<Element>
        try { matched = document.querySelectorAll(rule.selector) } catch { continue }
        let count = 0
        for (const el of matched) {
          if (count >= 40 || contentRoot(el)) break
          const raw = ((el as HTMLElement).innerText || el.textContent || '').replace(/\s+/g, ' ').trim()
          let badgeText = rule.label || ''
          if (!badgeText && rule.extract === 'price') {
            const p = parsePrice(raw)
            if (p !== undefined) badgeText = `${rule.prefix ?? ''}$${p}`
          } else if (!badgeText && rule.extract === 'rating') {
            const r = parseRating(raw)
            if (r !== undefined) badgeText = `${rule.prefix ?? '★ '}${r}`
          } else if (!badgeText && rule.extract === 'text' && raw) {
            badgeText = `${rule.prefix ?? ''}${raw.slice(0, 28)}`
          }
          if (!badgeText) continue
          const tag = document.createElement('span')
          tag.setAttribute('data-cb-lens-badge', '1')
          tag.textContent = badgeText
          tag.style.cssText = `display:inline-block;margin-left:6px;padding:1px 6px;border-radius:999px;font:600 11px/1.4 system-ui,sans-serif;vertical-align:middle;background:${rule.bg || '#0f5c6e'};color:${rule.color || '#fff'}`
          el.appendChild(tag)
          count++
        }
      }
    }
    const applyLenses = (): void => {
      const enabled = activeLenses.filter(l => l.enabled)
      activeGuards = enabled.flatMap(l => l.actionGuards ?? [])
      activeBadges = enabled.flatMap(l => l.badges ?? [])
      const css = compileSharedLensesCss(enabled)
      let style = document.getElementById('cb-lenses')
      if (!css) {
        style?.remove()
      } else {
        if (!style) {
          style = document.createElement('style')
          style.id = 'cb-lenses'
          ;(document.head || document.documentElement)?.append(style)
        }
        if (style.textContent !== css) style.textContent = css
      }
      applyLensBadges()
    }
    const setLenses = (lenses: SharedLens[]): void => {
      activeLenses = Array.isArray(lenses) ? lenses : []
      applyLenses()
    }
    /** Sandbox iframes omit `allow-modals` (so `window.confirm` is silently suppressed); delegate to host dialog. */
    const checkActionGuard = (event: Event): boolean => {
      if (!activeGuards.length || !event.isTrusted) return false
      const target = targetOf(event)
      if (!target) return false
      if (bypassGuardTarget && (target === bypassGuardTarget || bypassGuardTarget.contains(target))) {
        bypassGuardTarget = null
        return false
      }
      for (const guard of activeGuards) {
        try {
          const hit = target.matches(guard.selector) ? target : target.closest(guard.selector)
          if (hit) {
            event.preventDefault()
            event.stopImmediatePropagation()
            const id = `g_${guardSeq++}`
            pendingGuards.set(id, { target: hit, eventType: event.type })
            const elLabel = ((hit as HTMLElement).innerText || hit.getAttribute('aria-label') || hit.tagName).replace(/\s+/g, ' ').trim().slice(0, 60)
            post({ t: 'guard-confirm', id, guard, label: elLabel })
            return true
          }
        } catch { /* skip malformed guard selector */ }
      }
      return false
    }
    const resolveGuardReply = (id: string, allowed: boolean): void => {
      const pendingGuard = pendingGuards.get(id)
      pendingGuards.delete(id)
      if (!pendingGuard || !allowed || !pendingGuard.target.isConnected) return
      bypassGuardTarget = pendingGuard.target
      realSetTimeout(() => { if (bypassGuardTarget === pendingGuard.target) bypassGuardTarget = null }, 500)
      if (pendingGuard.eventType === 'submit' && pendingGuard.target instanceof HTMLFormElement) {
        pendingGuard.target.requestSubmit()
      } else if (pendingGuard.target instanceof HTMLElement) {
        pendingGuard.target.click()
      }
    }
    const applyHides = (): void => {
      if (!extraHides.size) return
      let style = document.getElementById('cb-hide')
      if (!style) {
        style = document.createElement('style')
        style.id = 'cb-hide'
        ;(document.head || document.documentElement)?.append(style)
      }
      const rules = [...extraHides].map(([s, mode]) => mode === 'blur'
        ? `${s}:not(html):not(body):not(article):not(main):not([role="main"]){filter:blur(12px)!important;user-select:none!important}`
        : `${s}:not(html):not(body):not(article):not(main):not([role="main"]){display:none!important;visibility:hidden!important;pointer-events:none!important}`).join('')
      // This runs whenever something is added to the page, and must not add anything itself.
      if (style.textContent !== rules) style.textContent = rules
      for (const [selector, mode] of extraHides) hideSelector(selector, mode)
      unlockWall()
    }
    const leftoverUp = (): boolean => extraHides.size > 0 && [...extraHides].some(([selector, mode]) => {
      if (mode === 'blur') return false
      try { return [...document.querySelectorAll(selector)].some(node => !contentRoot(node)) } catch { return false }
    })
    const hideCruft = (root: ParentNode): void => {
      if (root instanceof Element) hideOne(root)
      for (const node of root.querySelectorAll(CRUFT_SELECTOR)) hideOne(node)
      hideLeftoverWalls()
    }
    /** A signup wall over a page that already has its public content. A page that is only the wall stays. */
    const hideLeftoverWalls = (): void => {
      if (!document.body) return
      const pageWords = ((document.body.innerText || '').replace(/\s+/g, ' ').trim())
      if (pageWords.length < 400) return
      const wallWords = /(?:create (?:an )?account|sign up|explore the app|already have an account|log in to (?:continue|see|watch)|join (?:reddit|tiktok)|don'?t have an account)/i
      for (const node of document.querySelectorAll('dialog,[role="dialog"],[aria-modal="true"]')) {
        if (!(node instanceof HTMLElement) || contentRoot(node)) continue
        const text = (node.innerText || '').replace(/\s+/g, ' ')
        if (!wallWords.test(text)) continue
        if (aboutCookies(text) && !/create (?:an )?account|explore the app/i.test(text)) continue
        node.setAttribute('hidden', '')
        node.style.setProperty('display', 'none', 'important')
      }
      unlockWall()
    }
    const keepScroll = (event: Event): void => { if (wallUp() || leftoverUp()) event.stopImmediatePropagation() }
    /** What lies over the page. A full walk with getComputedStyle freezes a large listing. */
    const coverings = (): Array<{ selector: string; text: string }> => {
      const leftovers: Array<{ selector: string; text: string }> = []
      const seen = new Set<string>()
      const layers = new Set<Element>()
      const vw = Math.max(1, window.innerWidth)
      const vh = Math.max(1, window.innerHeight)
      const candidates = new Set<Element>()
      for (const el of document.body.children) candidates.add(el)
      for (const el of document.body.querySelectorAll('dialog,[role="dialog"],[role="alertdialog"],[aria-modal="true"],[popover],[style*="position:fixed"],[style*="position: fixed"],[style*="position:sticky"],[style*="position: sticky"]')) candidates.add(el)
      for (const el of document.body.querySelectorAll('[id*="overlay" i],[id*="modal" i],[id*="banner" i],[id*="popup" i],[id*="cookie" i],[id*="consent" i],[id*="gate" i],[class*="overlay" i],[class*="modal" i],[class*="banner" i],[class*="popup" i],[class*="cookie" i],[class*="consent" i],[class*="gate" i]')) candidates.add(el)
      for (const el of candidates) {
        if (leftovers.length >= 8) break
        if (!(el instanceof HTMLElement) || contentRoot(el)) continue
        const st = getComputedStyle(el)
        if (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) <= 0.05) continue
        const rect = el.getBoundingClientRect()
        if (rect.width < 40 || rect.height < 24) continue
        const name = `${el.id} ${el.className} ${el.getAttribute('aria-label') ?? ''}`
        const overlayish = /(?:overlay|modal|banner|popup|gate|interstitial|consent|cookie|paywall|reg-?wall)/i.test(name)
        const covers = rect.width * rect.height > vw * vh * 0.25
        const fixed = st.position === 'fixed' || st.position === 'sticky'
        if (st.pointerEvents === 'none' || (overlayish ? st.position === 'static' : !(fixed && covers))) continue
        // What holds the page itself does not lie over it.
        if (el.querySelector('article,main,[role="main"]') || [...layers].some(l => l.contains(el))) continue
        layers.add(el)
        const selector = el.id ? `#${CSS.escape(el.id)}` : el.classList.length ? `.${CSS.escape(el.classList[0]!)}` : ''
        if (!selector || seen.has(selector)) continue
        seen.add(selector)
        leftovers.push({ selector, text: (el.innerText || '').trim().slice(0, 80) })
      }
      return leftovers
    }
    const look = (): void => {
      try {
        if (!document.body || !may.act) return
        const leftovers = coverings()
        const vh = Math.max(1, window.innerHeight)
        const htmlStyle = getComputedStyle(document.documentElement)
        const bodyStyle = getComputedStyle(document.body)
        const root = document.querySelector('article, main, [role="main"]')
        post({
          t: 'look',
          leftovers,
          scrollLocked: Math.max(document.documentElement.scrollHeight, document.body.scrollHeight) > vh * 1.3 && (htmlStyle.overflowY === 'hidden' || bodyStyle.overflowY === 'hidden' || document.body.style.height === '100vh'),
          contentHidden: Boolean(root && (getComputedStyle(root).display === 'none' || getComputedStyle(root).visibility === 'hidden')),
        })
      } catch { /* a look is only a hint for the hoster */ }
    }
    let lookWait = 0
    const scheduleLook = (): void => {
      realClearTimeout(lookWait)
      lookWait = realSetTimeout(look, 250) as unknown as number
    }
    const cruftScript = URL.createObjectURL(new Blob([''], { type: 'text/javascript' }))

    Object.defineProperty(win, '__cb_loc', { configurable: true, get: () => address, set: go })
    define('__cb_setLoc', (v: unknown) => { go(v); return v })
    define('__cb_self', window)
    define('__cb_get', read)
    define('__cb_set', write)
    define('__cb_ref', (obj: unknown, key: PropertyKey) => ({ get v() { return read(obj, key) }, set v(value: unknown) { write(obj, key, value) } }))
    define('__cb_key', (key: unknown) => typeof key === 'string' && KEYS.includes(key) ? `__cb_${key}` : key)
    define('__cb_frame', (v: unknown) => isTop && (v === window.top || v === window.parent) ? window : v)
    // Frames of the sandbox have no origin, so a message meant for a site's origin goes by '*'.
    define('__cb_origin', (v: unknown): unknown => v && typeof v === 'object' && 'targetOrigin' in v ? { ...v, targetOrigin: '*' } : typeof v === 'string' && isWeb(v) ? '*' : v)
    define('__cb_wrap', (obj: unknown) => obj !== window && obj !== document ? obj : new Proxy(obj as Bag, {
      get(target, key) {
        const v = read(target, key)
        return typeof v === 'function' && !v.prototype ? v.bind(target) : v
      },
    }))
    define('__cb_rw', source)
    define('__cb_Function', function (...args: string[]) {
      if (args.length) args[args.length - 1] = source(String(args[args.length - 1])) as string
      return new Function(...args)
    })
    for (const key of KEYS) {
      Object.defineProperty(Object.prototype, `__cb_${key}`, {
        configurable: true,
        get(this: unknown) { return read(this, key) },
        set(this: unknown, value: unknown) { write(this, key, value) },
      })
    }

    // ---- Downloads ----
    const local = new Map<string, string>() // hash -> blob URL
    const types = new Map<string, Blob>()
    const keep = (blobs: Start['blobs']): void => {
      for (const [hash, type, bytes] of blobs) {
        if (local.has(hash)) continue
        const blob = new Blob([bytes], { type })
        types.set(hash, blob)
        local.set(hash, URL.createObjectURL(blob))
      }
    }
    const assets = new Map<string, Promise<string | null>>()
    /** Addresses whose rewritten copies are already here, for document.write which cannot wait. */
    const ready = new Map<string, string>()
    /** The local address of something on the site, or null when the site does not have it. */
    const asset = (url: string, kind: 'raw' | 'font' | 'script' | 'style'): Promise<string | null> => {
      if (kind === 'script' && cruftUrl(url)) return Promise.resolve(cruftScript)
      if (kind === 'style' && cruftUrl(url)) return Promise.resolve(URL.createObjectURL(new Blob([''], { type: 'text/css' })))
      if (kind === 'raw' && cruftPixel(url)) return Promise.resolve(null)
      const key = `${kind} ${url}`
      let found = assets.get(key)
      if (!found) {
        found = ask({ t: 'asset', url, kind, from: here.href }).then(m => {
          keep(m.blobs ?? [])
          const blob = m.hash ? local.get(m.hash) ?? null : null
          if (blob) ready.set(url, blob)
          return blob
        })
        assets.set(key, found)
      }
      return found
    }

    define('__cb_url', (raw: unknown, base: string) => /^(?:\.{0,2}\/|[a-z][a-z0-9+.-]*:)/i.test(String(raw)) ? absolute(raw, base) : String(raw))
    const mapped = new Set<string>()
    /** Gets a module with all it imports, and tells the browser where the copies are. */
    const bringModule = async (url: string): Promise<string | null> => {
      const m = await ask({ t: 'asset', url, kind: 'module', from: here.href })
      keep(m.blobs ?? [])
      const modules = (m.modules ?? {}) as Record<string, string>
      const imports: Record<string, string> = {}
      for (const [at, hash] of Object.entries(modules)) {
        if (mapped.has(at)) continue
        mapped.add(at)
        imports[at] = local.get(hash)!
      }
      if (Object.keys(imports).length) {
        const map = document.createElement('script')
        map.type = 'importmap'
        map.textContent = JSON.stringify({ imports })
        document.head.append(map)
        map.remove()
      }
      return local.get(modules[url]) ?? null
    }
    define('__cb_import', async (spec: string, options?: { with?: { type?: string } }) => {
      if (options?.with?.type === 'json') return { default: await (await (win.fetch as typeof fetch)(spec)).json() }
      if (isWeb(spec) && !mapped.has(spec)) await bringModule(spec)
      return import(spec)
    })
    const metas = new Map<string, unknown>()
    define('__cb_meta', (url: string) => {
      let meta = metas.get(url)
      if (!meta) metas.set(url, meta = { url, resolve: (s: string) => absolute(s, url) })
      return meta
    })

    // ---- Requests ----
    const counts = new Map<string, number>()
    const count = (key: string): number => {
      const n = counts.get(key) ?? 0
      counts.set(key, n + 1)
      return n
    }
    /** Repeating what happened before this copy existed: with the answers of that time. After that it asks for itself. */
    let catchingUp = true
    const turns = new Map<string, number>()
    const TELEMETRY = /\/(?:ajax\/bz|a\/bz|logging_client_events|api\/telemetry|beacon|analytics|__telemetry|collect|g\/collect|pagead)(?:[/?#]|$)/i
    const unneeded = (url: string): boolean => TELEMETRY.test(url) || cruftUrl(url) || cruftPixel(url)
    const streams = new Map<number, ReadableStreamDefaultController<Uint8Array>>()

    async function request(url: string, method: string, headers: Record<string, string>, body: ArrayBuffer | null, mode: string, credentials: string): Promise<Response> {
      if (unneeded(url)) return new Response(null, { status: 204 })
      const key = `${method} ${url} ${body ? digest(new Uint8Array(body)) : ''}`
      const n = catchingUp ? turns.get(key) ?? 0 : -1
      if (catchingUp) turns.set(key, n + 1)
      const cause = op
      const id = nextId++
      const answer = await new Promise<Message>(resolve => {
        pending.set(id, resolve)
        post({
          t: 'fetch', id, url, method, headers, body, mode, credentials, view: [innerWidth, innerHeight], from: here.href, n, op: cause, mine,
          k: cause ? count(`${cause} ${method} ${url.split('?')[0]}`) : 0,
        }, body ? [body] : [])
      })
      if (answer.error) throw new TypeError('Failed to fetch')
      if (answer.opaque) return Object.defineProperties(new Response(null), { status: { value: 0 }, ok: { value: false }, type: { value: 'opaque' } })
      const status = answer.status as number
      const empty = [101, 204, 205, 304].includes(status)
      const content = answer.stream ? new ReadableStream<Uint8Array>({ start: c => { streams.set(id, c) }, cancel: () => { streams.delete(id) } }) : empty ? null : answer.body
      const response = new Response(content, { status: status < 200 ? 502 : status, headers: answer.headers })
      Object.defineProperty(response, 'url', { value: answer.url ?? url.split('#')[0] })
      return response
    }

    const inSandbox = (url: string): boolean => /^(?:blob|data):/i.test(url)
    win.fetch = async function (input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
      const raw = input instanceof Request ? input.url : String(input)
      if (inSandbox(raw)) return realFetch(input, init)
      const url = absolute(raw)
      if (!isWeb(url)) throw new TypeError('Failed to fetch')
      const cause = op
      const own = mine
      const req = input instanceof Request ? new Request(input, init) : new Request(url, { ...init, mode: undefined, ...(init?.body instanceof ReadableStream ? { duplex: 'half' } : {}) } as RequestInit)
      const signal = init?.signal ?? (input instanceof Request ? input.signal : null)
      signal?.throwIfAborted()
      const body = req.method === 'GET' || req.method === 'HEAD' ? null : await req.arrayBuffer()
      const sent = within(cause, own, () => request(url.split('#')[0], req.method, Object.fromEntries(req.headers), body?.byteLength ? body : null, init?.mode ?? (input instanceof Request ? input.mode : 'cors'), req.credentials))
      if (!signal) return sent
      return Promise.race([sent, new Promise<never>((_, no) => signal.addEventListener('abort', () => no(signal.reason), { once: true }))])
    }

    const RealXHR = XMLHttpRequest
    class SharedXHR extends EventTarget {
      static readonly UNSENT = 0
      static readonly OPENED = 1
      static readonly HEADERS_RECEIVED = 2
      static readonly LOADING = 3
      static readonly DONE = 4
      readonly UNSENT = 0
      readonly OPENED = 1
      readonly HEADERS_RECEIVED = 2
      readonly LOADING = 3
      readonly DONE = 4
      readyState = 0
      status = 0
      statusText = ''
      responseURL = ''
      responseType: XMLHttpRequestResponseType = ''
      timeout = 0
      withCredentials = false
      readonly upload = new EventTarget()
      private call = { method: 'GET', url: '' }
      private readonly sent = new Headers()
      private got: Headers | null = null
      private bytes = new ArrayBuffer(0)
      private turn = 0
      private mime: string | null = null
      private parsed: unknown

      open(method: string, url: string | URL): void {
        this.turn++
        this.call = { method: method.toUpperCase(), url: absolute(url).split('#')[0] }
        this.state(1)
      }
      setRequestHeader(k: string, v: string): void { this.sent.append(k, v) }
      overrideMimeType(mime: string): void { this.mime = mime }
      getResponseHeader(k: string): string | null { return this.got?.get(k) ?? null }
      getAllResponseHeaders(): string { return this.got ? [...this.got].map(([k, v]) => `${k}: ${v}\r\n`).join('') : '' }
      abort(): void {
        this.turn++
        if (this.readyState > 0 && this.readyState < 4) this.finish('abort')
      }
      send(body?: Document | XMLHttpRequestBodyInit | null): void {
        const turn = ++this.turn
        const { method, url } = this.call
        if (body instanceof Document) body = new XMLSerializer().serializeToString(body)
        const sent = inSandbox(url) ? realFetch(url) : (win.fetch as typeof fetch)(url, { method, headers: this.sent, credentials: this.withCredentials ? 'include' : 'same-origin', body: method === 'GET' || method === 'HEAD' ? null : body })
        sent.then(async res => {
          const bytes = await res.arrayBuffer()
          if (turn !== this.turn) return
          this.status = res.status
          this.statusText = res.statusText
          this.responseURL = res.url
          this.got = res.headers
          this.state(2)
          this.bytes = bytes
          this.parsed = undefined
          this.state(3)
          this.finish('load')
        }).catch(() => { if (turn === this.turn) { this.status = 0; this.finish('error') } })
      }
      private state(n: number): void {
        this.readyState = n
        this.tell(new Event('readystatechange'))
      }
      private finish(type: string): void {
        this.state(4)
        const progress = { lengthComputable: true, loaded: this.bytes.byteLength, total: this.bytes.byteLength }
        if (type === 'load') this.tell(new ProgressEvent('progress', progress))
        this.tell(new ProgressEvent(type, progress))
        this.tell(new ProgressEvent('loadend', progress))
      }
      private tell(event: Event): void {
        ;(this as unknown as Bag)[`on${event.type}`]?.call(this, event)
        this.dispatchEvent(event)
      }
      get responseText(): string {
        const label = /charset=([\w-]+)/i.exec(this.mime ?? this.got?.get('content-type') ?? '')?.[1]
        try { return new TextDecoder(label).decode(this.bytes) } catch { return new TextDecoder().decode(this.bytes) }
      }
      get responseXML(): Document | null {
        const type = (this.mime ?? this.got?.get('content-type') ?? '').split(';')[0]
        return /xml|html/.test(type) ? new DOMParser().parseFromString(this.responseText, (type || 'text/xml') as DOMParserSupportedType) : null
      }
      get response(): unknown {
        if (this.responseType === '' || this.responseType === 'text') return this.responseText
        if (this.readyState !== 4) return null
        if (this.parsed === undefined) {
          const type = this.got?.get('content-type') ?? ''
          try {
            this.parsed = this.responseType === 'json' ? JSON.parse(this.responseText) : this.responseType === 'arraybuffer' ? this.bytes
              : this.responseType === 'blob' ? new Blob([this.bytes], { type }) : new DOMParser().parseFromString(this.responseText, 'text/html')
          } catch { this.parsed = null }
        }
        return this.parsed
      }
    }
    for (const type of ['readystatechange', 'load', 'error', 'abort', 'timeout', 'loadstart', 'loadend', 'progress']) {
      Object.defineProperty(SharedXHR.prototype, `on${type}`, { value: null, writable: true })
    }
    win.XMLHttpRequest = SharedXHR
    void RealXHR
    navigator.sendBeacon = (url, data) => {
      if (!unneeded(absolute(url))) void (win.fetch as typeof fetch)(url, { method: 'POST', body: data, mode: 'no-cors', credentials: 'include' }).catch(() => {})
      return true
    }
    win.EventSource = class extends EventTarget {
      static readonly CONNECTING = 0
      static readonly OPEN = 1
      static readonly CLOSED = 2
      readyState = 0
      readonly url: string
      readonly withCredentials: boolean
      onopen: ((e: Event) => void) | null = null
      onmessage: ((e: Event) => void) | null = null
      onerror: ((e: Event) => void) | null = null
      constructor(url: string | URL, { withCredentials = false }: EventSourceInit = {}) {
        super()
        this.url = absolute(url)
        this.withCredentials = withCredentials
        void this.pull()
      }
      private async pull(): Promise<void> {
        try {
          const res = await (win.fetch as typeof fetch)(this.url, { headers: { accept: 'text/event-stream' }, credentials: this.withCredentials ? 'include' : 'same-origin' })
          const reader = res.body!.pipeThrough(new TextDecoderStream() as never).getReader() as unknown as ReadableStreamDefaultReader<string>
          this.readyState = 1
          this.tell('onopen', new Event('open'))
          let held = ''
          for (;;) {
            const { done, value } = await reader.read()
            if (done || this.readyState === 2) break
            const events = (held + value).split(/\r?\n\r?\n/)
            held = events.pop()!
            for (const text of events) {
              let type = 'message'
              let lastEventId = ''
              const data: string[] = []
              for (const line of text.split(/\r?\n/)) {
                const [, k, v] = /^([^:]+):? ?(.*)$/.exec(line) ?? []
                if (k === 'data') data.push(v)
                else if (k === 'event') type = v
                else if (k === 'id') lastEventId = v
              }
              if (data.length) this.tell('onmessage', new MessageEvent(type, { data: data.join('\n'), lastEventId, origin: new URL(this.url).origin }))
            }
          }
        } catch { /* reported below */ }
        if (this.readyState !== 2) {
          this.readyState = 2
          this.tell('onerror', new Event('error'))
        }
      }
      private tell(handler: 'onopen' | 'onmessage' | 'onerror', event: Event): void {
        if (handler !== 'onmessage' || event.type === 'message') this[handler]?.(event)
        this.dispatchEvent(event)
      }
      close(): void { this.readyState = 2 }
    }

    // ---- WebSockets ----
    const sockets = new Map<string, SharedSocket>()
    class SharedSocket extends EventTarget {
      static readonly CONNECTING = 0
      static readonly OPEN = 1
      static readonly CLOSING = 2
      static readonly CLOSED = 3
      readonly CONNECTING = 0
      readonly OPEN = 1
      readonly CLOSING = 2
      readonly CLOSED = 3
      readyState = 0
      readonly url: string
      protocol = ''
      extensions = ''
      bufferedAmount = 0
      binaryType: BinaryType = 'blob'
      onopen: ((e: Event) => void) | null = null
      onmessage: ((e: Event) => void) | null = null
      onclose: ((e: Event) => void) | null = null
      onerror: ((e: Event) => void) | null = null
      private readonly key: string
      private sent = 0
      constructor(url: string | URL, protocols: string | string[] = []) {
        super()
        this.url = absolute(url).replace(/^http/i, 'ws')
        this.key = `${frame.join('.')}|${this.url}|${count(`ws ${this.url}`)}`
        sockets.set(this.key, this)
        post({ t: 'ws-open', key: this.key, url: this.url, protocols: [protocols].flat(), from: here.href })
      }
      send(data: string | ArrayBufferLike | Blob | ArrayBufferView): void {
        if (this.readyState === 0) throw new DOMException('Still in CONNECTING state.', 'InvalidStateError')
        if (this.readyState > 1) return
        const cause = op
        const head = { t: 'ws-send', key: this.key, binary: typeof data !== 'string', op: cause, mine, ...(cause ? { k: count(`${cause} ${this.key}`) } : { i: this.sent++ }) }
        if (data instanceof Blob) void data.arrayBuffer().then(body => post({ ...head, body }))
        else if (typeof data === 'string') post({ ...head, body: new TextEncoder().encode(data).buffer })
        else post({ ...head, body: ArrayBuffer.isView(data) ? data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) : data.slice(0) })
      }
      close(code = 1000, reason = ''): void {
        if (this.readyState > 1) return
        post({ t: 'ws-close', key: this.key })
        this.readyState = 2
        realSetTimeout(() => this.take({ t: 'ws-closed', code, reason }), 0)
      }
      take(m: Message): void {
        if (this.readyState === 3) return
        if (m.t === 'ws-opened') {
          this.readyState = 1
          this.protocol = m.protocol
          this.tell('onopen', new Event('open'))
        } else if (m.t === 'ws-message') {
          const data = !m.binary ? new TextDecoder().decode(m.body) : this.binaryType === 'arraybuffer' ? m.body : new Blob([m.body])
          this.tell('onmessage', new MessageEvent('message', { data, origin: new URL(this.url).origin }))
        } else {
          if (this.readyState === 0) this.tell('onerror', new Event('error'))
          this.readyState = 3
          sockets.delete(this.key)
          this.tell('onclose', new CloseEvent('close', { code: m.code, reason: m.reason, wasClean: m.code === 1000 }))
        }
      }
      private tell(handler: 'onopen' | 'onmessage' | 'onclose' | 'onerror', event: Event): void {
        this[handler]?.(event)
        this.dispatchEvent(event)
      }
    }
    win.WebSocket = SharedSocket
    // Would tell the site each viewer's own address, past the hoster.
    for (const name of ['RTCPeerConnection', 'webkitRTCPeerConnection', 'WebTransport']) if (name in win) Object.defineProperty(win, name, { value: undefined, configurable: true })

    // ---- Workers: their script has to be fetched first, so messages wait for it ----
    if (window.Worker) {
      const RealWorker = Worker
      win.Worker = class extends EventTarget {
        onmessage: ((e: MessageEvent) => void) | null = null
        onerror: ((e: Event) => void) | null = null
        onmessageerror: ((e: Event) => void) | null = null
        private real: Worker | null = null
        private stopped = false
        private readonly queue: Array<[unknown, Transferable[]]> = []
        constructor(url: string | URL, options?: WorkerOptions) {
          super()
          const raw = String(url)
          const module = options?.type === 'module'
          const start = (script: string | null, files: Record<string, string> = {}): void => {
            if (this.stopped) return
            if (!script) return this.fail()
            const name = inSandbox(raw) ? here.href : absolute(raw)
            const prelude = `const u=new URL(${JSON.stringify(name)});self.__cb_self=self;self.__cb_loc=u;self.__cb_get=(o,k)=>o===self&&k==='location'?u:o[k];self.__cb_set=(o,k,v)=>o[k]=v;self.__cb_ref=(o,k)=>({get v(){return __cb_get(o,k)},set v(x){o[k]=x}});self.__cb_key=k=>k==='location'?'__cb_location':k;self.__cb_setLoc=v=>v;self.__cb_wrap=o=>o;self.__cb_rw=c=>typeof c==='string'?c.replace(/\\b(?:window|document|self|globalThis)\\s*\\.\\s*location\\b/g,m=>'__cb_get('+m.slice(0,m.indexOf('.'))+',"location")').replace(/\\blocation\\.(href|origin|protocol|host|hostname|port|pathname|search|hash|assign|replace|reload|toString)\\b/g,'__cb_loc.$1'):c;self.__cb_Function=function(...a){if(a.length)a[a.length-1]=self.__cb_rw(String(a[a.length-1]));return Function(...a)};self.__cb_frame=v=>v;self.__cb_origin=v=>v;self.__cb_url=(s,b)=>new URL(s,b).href;self.__cb_import=s=>import(s);self.__cb_meta=url=>({url});const files=${JSON.stringify(files)};self.__cb_importScripts=(...us)=>importScripts(...us.map(x=>files[x]||x));for(const k of ['location','top','parent'])Object.defineProperty(Object.prototype,'__cb_'+k,{configurable:true,get(){return __cb_get(this,k)},set(v){this[k]=v}});`
              + `let n=0;const w=new Map();self.fetch=async(i,o={})=>{const r=new Request(typeof i==='object'&&i.url?i:new URL(i,u),o);const id=++n;const body=['GET','HEAD'].includes(r.method)?null:await r.arrayBuffer();postMessage({__cb:'fetch',id,url:r.url,method:r.method,headers:[...r.headers],body,mode:o.mode||(typeof i==='object'&&i.mode)||'cors',credentials:r.credentials});const a=await new Promise(f=>w.set(id,f));if(!a.status)throw new TypeError('Failed to fetch');return new Response([204,304].includes(a.status)?null:a.body,{status:a.status,headers:a.headers})};addEventListener('message',e=>{if(e.data&&e.data.__cb==='reply'){e.stopImmediatePropagation();w.get(e.data.id)?.(e.data);w.delete(e.data.id)}});`
            const body = module ? `${prelude}\nimport(${JSON.stringify(script)});` : `${prelude}\nimportScripts(${JSON.stringify(script)});`
            this.real = new RealWorker(URL.createObjectURL(new Blob([body], { type: 'text/javascript' })), { name: options?.name })
            this.real.onmessage = e => {
              if (e.data?.__cb === 'fetch') return void this.serve(e.data)
              this.tell('onmessage', new MessageEvent('message', { data: e.data, ports: [...e.ports] }))
            }
            this.real.onerror = e => this.tell('onerror', new ErrorEvent('error', { message: e.message }))
            for (const [data, transfer] of this.queue.splice(0)) this.real.postMessage(data, transfer)
          }
          const boot = async (): Promise<void> => {
            try {
              if (module) {
                const entry = inSandbox(raw) ? raw : absolute(raw)
                const codes = new Map<string, string>()
                if (inSandbox(raw)) {
                  const text = await (await realFetch(raw)).text()
                  codes.set(entry, rewriteJsDetailed(text, { baseUrl: here.href, isModule: true }).code)
                } else {
                  const m = await ask({ t: 'asset', url: entry, kind: 'module', from: here.href })
                  keep(m.blobs ?? [])
                  for (const [address, hash] of Object.entries((m.modules ?? {}) as Record<string, string>)) {
                    const packed = local.get(hash)
                    if (packed) codes.set(address, await (await realFetch(packed)).text())
                  }
                }
                const remapped = new Map<string, string>()
                const pending = new Set(codes.keys())
                while (pending.size) {
                  let progressed = false
                  for (const address of [...pending]) {
                    const code = codes.get(address)!
                    const deps = [...code.matchAll(/\b(?:from|import)\s*"(https?:[^"]+)"|\bimport\s*\(\s*"(https?:[^"]+)"/g)].map(m => m[1] ?? m[2])
                    if (deps.some(dep => codes.has(dep) && !remapped.has(dep) && dep !== address)) continue
                    let next = code
                    for (const [from, to] of remapped) next = next.replaceAll(JSON.stringify(from), JSON.stringify(to))
                    remapped.set(address, URL.createObjectURL(new Blob([next], { type: 'text/javascript' })))
                    pending.delete(address)
                    progressed = true
                  }
                  if (!progressed) {
                    for (const address of pending) {
                      let next = codes.get(address)!
                      for (const [from, to] of remapped) next = next.replaceAll(JSON.stringify(from), JSON.stringify(to))
                      remapped.set(address, URL.createObjectURL(new Blob([next], { type: 'text/javascript' })))
                    }
                    break
                  }
                }
                start(remapped.get(entry) ?? remapped.get(absolute(raw)) ?? null)
                return
              }
              let script: string | null = null
              if (inSandbox(raw)) {
                const text = await (await realFetch(raw)).text()
                script = URL.createObjectURL(new Blob([rewriteJsDetailed(text, { baseUrl: here.href }).code], { type: 'text/javascript' }))
              } else script = await asset(absolute(raw), 'script')
              if (!script) return start(null)
              const files: Record<string, string> = {}
              const seen = new Set<string>()
              const visit = async (blob: string): Promise<void> => {
                const text = await (await realFetch(blob)).text()
                for (const match of text.matchAll(/__cb_importScripts\((?:[^)]*?)"(https?:[^"]+)"/g)) {
                  const next = match[1]
                  if (seen.has(next)) continue
                  seen.add(next)
                  const found = await asset(next, 'script')
                  if (!found) continue
                  files[next] = found
                  await visit(found)
                }
              }
              await visit(script)
              start(script, files)
            } catch { start(null) }
          }
          void boot()
        }
        private async serve({ id, url, method, headers, body, mode, credentials }: Message): Promise<void> {
          try {
            const res = await request(url, method, Object.fromEntries(headers), body, mode, credentials)
            const bytes = await res.arrayBuffer()
            this.real?.postMessage({ __cb: 'reply', id, status: res.status, headers: [...res.headers], body: bytes }, [bytes])
          } catch { this.real?.postMessage({ __cb: 'reply', id, status: 0 }) }
        }
        private fail(): void { this.tell('onerror', new ErrorEvent('error', { message: 'The worker script could not be loaded' })) }
        private tell(handler: 'onmessage' | 'onerror', event: any): void {
          this[handler]?.(event)
          this.dispatchEvent(event)
        }
        postMessage(data: unknown, transfer: Transferable[] | StructuredSerializeOptions = []): void {
          const list = Array.isArray(transfer) ? transfer : transfer.transfer ?? []
          if (this.real) this.real.postMessage(data, list)
          else this.queue.push([data, list])
        }
        terminate(): void {
          this.stopped = true
          this.real?.terminate()
        }
      }
      if ('SharedWorker' in win) Object.defineProperty(win, 'SharedWorker', { value: undefined, configurable: true })
    }

    // ---- Storage starts as the hoster's, then each copy keeps its own; hoster writes go back ----
    const storage = (seed: Record<string, string> | undefined, kind: 'local' | 'session'): Storage => {
      const data = new Map(Object.entries(seed ?? {}))
      const note = (op: string, key?: string, value?: string): void => { post({ t: 'storage', kind, op, key, value, url: here.href }) }
      const api: Bag = {
        getItem: (k: unknown) => data.get(String(k)) ?? null,
        setItem: (k: unknown, v: unknown) => { data.set(String(k), String(v)); note('set', String(k), String(v)) },
        removeItem: (k: unknown) => { data.delete(String(k)); note('remove', String(k)) },
        clear: () => { data.clear(); note('clear') },
        key: (i: number) => [...data.keys()][i] ?? null,
      }
      return new Proxy(api, {
        get: (_, k) => k === 'length' ? data.size : k in api ? api[k] : typeof k === 'string' ? data.get(k) : undefined,
        set: (_, k, v) => { data.set(String(k), String(v)); note('set', String(k), String(v)); return true },
        deleteProperty: (_, k) => { data.delete(String(k)); note('remove', String(k)); return true },
        has: (_, k) => k in api || data.has(String(k)),
        ownKeys: () => [...data.keys()],
        getOwnPropertyDescriptor: (_, k) => data.has(String(k)) ? { value: data.get(String(k)), enumerable: true, configurable: true, writable: true } : undefined,
      }) as unknown as Storage
    }
    Object.defineProperty(win, 'localStorage', { value: storage(head.storage?.local, 'local'), configurable: true })
    Object.defineProperty(win, 'sessionStorage', { value: storage(head.storage?.session, 'session'), configurable: true })
    const cookies = new Map(head.cookies.map(c => { const i = c.indexOf('='); return [c.slice(0, i), c.slice(i + 1)] as const }))
    Object.defineProperty(Document.prototype, 'cookie', {
      configurable: true,
      get: () => [...cookies].map(([k, v]) => (k ? `${k}=${v}` : v)).join('; '),
      set(input: unknown) {
        const text = String(input)
        const [pair, ...rest] = text.split(';')
        const i = pair.indexOf('=')
        const name = i < 0 ? '' : pair.slice(0, i).trim()
        const flags = Object.fromEntries(rest.map(a => { const [k, ...v] = a.split('='); return [k.trim().toLowerCase(), v.join('=').trim()] }))
        const gone = 'max-age' in flags ? Number(flags['max-age']) <= 0 : 'expires' in flags && RealDate.parse(flags.expires) <= now()
        if (gone) cookies.delete(name)
        else cookies.set(name, pair.slice(i + 1).trim())
        post({ t: 'cookie', value: text, url: here.href })
      },
    })
    // It throws in a sandbox. Sites that find none use document.cookie.
    Reflect.deleteProperty(win, 'cookieStore')
    const says = (name: string, get: () => unknown): void => { Object.defineProperty(Document.prototype, name, { configurable: true, get }) }
    says('URL', () => here.href)
    says('documentURI', () => here.href)
    says('domain', () => here.hostname)
    says('referrer', () => '')
    Object.defineProperty(win, 'origin', { configurable: true, get: () => here.origin })
    const inert = Object.assign(new EventTarget(), {
      controller: null, ready: new Promise(() => {}), register: () => Promise.reject(new DOMException('Not available here', 'NotSupportedError')),
      getRegistration: () => Promise.resolve(undefined), getRegistrations: () => Promise.resolve([]), startMessages() {},
    })
    Object.defineProperty(Navigator.prototype, 'serviceWorker', { configurable: true, get: () => inert })
    // As in a private window of some browsers: there, but opening fails, which sites are ready for.
    const denied = (): unknown => {
      const request: Bag = Object.assign(new EventTarget(), { readyState: 'pending', result: undefined, error: null, onerror: null, onsuccess: null })
      realSetTimeout(() => {
        Object.assign(request, { readyState: 'done', error: new DOMException('A mutation operation was attempted on a database that did not allow mutations.', 'InvalidStateError') })
        const event = new Event('error', { cancelable: true })
        request.onerror?.call(request, event)
        request.dispatchEvent(event)
      }, 0)
      return request
    }
    Object.defineProperty(win, 'indexedDB', { configurable: true, value: { open: denied, deleteDatabase: denied, databases: () => Promise.resolve([]), cmp: (a: unknown, b: unknown) => (a === b ? 0 : (a as string) < (b as string) ? -1 : 1) } })
    Object.defineProperty(win, 'caches', { configurable: true, value: undefined })
    const held = new Map<string, Promise<unknown>>()
    const locks = {
      request(name: string, a: unknown, b?: unknown): Promise<unknown> {
        const options = (typeof a === 'function' ? {} : a) as LockOptions
        const run = (typeof a === 'function' ? a : b) as (lock: unknown) => unknown
        const before = held.get(name)
        if (before && options.ifAvailable) return Promise.resolve(run(null))
        const work = (before ?? Promise.resolve()).then(() => run({ name, mode: options.mode ?? 'exclusive' }))
        const over = work.catch(() => {}).then(() => { if (held.get(name) === over) held.delete(name) })
        held.set(name, over)
        return work
      },
      query: () => Promise.resolve({ held: [], pending: [] }),
    }
    Object.defineProperty(Navigator.prototype, 'locks', { configurable: true, get: () => locks })
    const quota = { estimate: () => Promise.resolve({ usage: 0, quota: 1e9 }), persist: () => Promise.resolve(false), persisted: () => Promise.resolve(false), getDirectory: () => Promise.reject(new DOMException('Storage directory access is denied.', 'SecurityError')) }
    Object.defineProperty(Navigator.prototype, 'storage', { configurable: true, get: () => quota })
    window.open = (url?: string | URL): Window | null => {
      if (url) open(absolute(url), undefined, true)
      return null
    }
    // Dialogs would stop one copy while the others go on.
    window.alert = m => post({ t: 'notice', message: String(m) })
    window.confirm = () => true
    window.prompt = (_m, d) => d ?? null

    // ---- Images, fonts, scripts and styles the page adds itself ----
    const SRC = Symbol('src')
    const kept = (el: Element, name: string): string | undefined => (el as unknown as Bag)[SRC]?.[name]
    const remember = (el: Element, name: string, value: string): void => { ((el as unknown as Bag)[SRC] ??= {})[name] = value }
    const realGet = Element.prototype.getAttribute
    const realSet = Element.prototype.setAttribute
    const setNow = (el: Element, name: string, value: string): void => apply(realSet, el, [name, value])
    let inOrder: Promise<unknown> = Promise.resolve()

    /** Scripts whose local copy was already asked for. A miss must not ask again. */
    const triedScripts = new WeakMap<HTMLScriptElement, string>()
    /** Points a script or stylesheet at its local copy once that is here. */
    function bring(el: HTMLScriptElement | HTMLLinkElement, name: 'src' | 'href', raw: string): void {
      const url = absolute(raw)
      remember(el, name, raw)
      if (el instanceof HTMLScriptElement) triedScripts.set(el, raw)
      if (isWeb(url)) setNow(el, 'data-cb-url', url)
      const isScript = el instanceof HTMLScriptElement
      if (isScript && cruftUrl(url)) {
        setNow(el, name, cruftScript)
        realSetTimeout(() => el.dispatchEvent(new Event('load')), 0)
        return
      }
      if (!isScript && cruftUrl(url)) {
        realSetTimeout(() => el.dispatchEvent(new Event('load')), 0)
        return
      }
      if (!isWeb(url)) {
        // A blob the page made never passed through the companion.
        if (!isScript || !inSandbox(url)) return setNow(el, name, raw)
        const cause = op
        const own = mine
        const module = el.type === 'module'
        void realFetch(url).then(r => r.text()).then(text => {
          if (kept(el, name) !== raw) return
          const next = rewriteJsDetailed(text, { baseUrl: baseOf(), isModule: module }).code
          within(cause, own, () => setNow(el, name, URL.createObjectURL(new Blob([next], { type: 'text/javascript' }))))
        }).catch(() => el.dispatchEvent(new Event('error')))
        return
      }
      if (!isScript && !/(?:^|\s)stylesheet(?:\s|$)/i.test(el.rel)) {
        // Hints: the page may wait for them, so say they are done.
        return void realSetTimeout(() => el.dispatchEvent(new Event('load')), 0)
      }
      const cause = op
      const own = mine
      const module = isScript && el.type === 'module'
      const got = module
        ? (cruftUrl(url) ? Promise.resolve(cruftScript) : bringModule(url))
        : asset(url, isScript ? 'script' : 'style')
      const before = inOrder
      const ready = got.then(async found => {
        if (isScript && el.async === false) await before
        if (kept(el, name) !== raw) return
        if (!found) return void el.dispatchEvent(new Event('error'))
        within(cause, own, () => setNow(el, name, found))
      })
      if (isScript && el.async === false) inOrder = ready.catch(() => {})
    }

    const rewrittenScripts = new WeakSet<HTMLScriptElement>()
    const realText = Object.getOwnPropertyDescriptor(Node.prototype, 'textContent')!
    const realHtml = Object.getOwnPropertyDescriptor(Element.prototype, 'innerHTML')!
    const scriptKind = (el: HTMLScriptElement): 'script' | 'module' | null => {
      if (el.noModule) return null
      const type = (el.type || '').trim().toLowerCase()
      if (type === 'module') return 'module'
      return !type || type.includes('javascript') || type.includes('ecmascript') ? 'script' : null
    }
    /** Inline script the page built itself never passed through the companion. */
    const rewriteScript = (el: HTMLScriptElement): void => {
      if (rewrittenScripts.has(el) || el.src || apply(realGet, el, ['src'])) return
      const kind = scriptKind(el)
      if (!kind) return
      const code = (apply(realText.get!, el, []) as string | null) ?? ''
      if (!code.trim()) return
      rewrittenScripts.add(el)
      if (cruftInline(code)) return void apply(realText.set!, el, [''])
      const next = rewriteJsDetailed(code, { baseUrl: baseOf(), isModule: kind === 'module' }).code
      if (next !== code) apply(realText.set!, el, [next])
    }
    const prepareNode = (node: Node): void => {
      if (node instanceof HTMLScriptElement) rewriteScript(node)
      else if (node instanceof Element || node instanceof DocumentFragment) {
        for (const script of node.querySelectorAll('script')) rewriteScript(script)
      }
    }
    const written = (parts: unknown[]): string => {
      const html = parts.map(String).join('')
      const { html: next } = rewriteHtml(html, baseOf(), { embed: false, pageUrl: here.href })
      return next.replace(/\b(src|href)="(https?:[^"]+)"/gi, (all, attr: string, url: string) => {
        const blob = ready.get(url.replace(/&amp;/g, '&'))
        return blob ? `${attr}="${blob}"` : all
      })
    }
    let writing = false
    let settling = start.html.includes('data-cb-settled')
    let settleReady = (): void => {}
    const settlingDone = settling ? new Promise<void>(resolve => { settleReady = resolve }) : Promise.resolve()
    const endSettling = (): void => { settling = false; settleReady() }
    const settledIds = new Set<string>()
    const rememberIds = (node: Node): void => {
      if (node instanceof Element) {
        if (node.id) settledIds.add(node.id)
        for (const el of node.querySelectorAll('[id]')) if (el.id) settledIds.add(el.id)
      } else if (node instanceof Document || node instanceof DocumentFragment) {
        for (const el of node.querySelectorAll('[id]')) if (el.id) settledIds.add(el.id)
      }
    }
    const realReplaceChild = Node.prototype.replaceChild
    const settledNode = (node: Node): boolean => node instanceof Element
      ? Boolean(node.id && settledIds.has(node.id))
      : node instanceof DocumentFragment && [...node.querySelectorAll('[id]')].some(el => settledIds.has(el.id))
    /** Same settled node, without writing out a large tree: that freezes a page of thousands of cards. */
    const alike = (a: Element, b: Element): boolean => {
      if (a.localName !== b.localName || a.id !== b.id || a.className !== b.className) return false
      if (a.childElementCount !== b.childElementCount || a.attributes.length !== b.attributes.length) return false
      if (!a.childElementCount && a.textContent !== b.textContent) return false
      if (a.childElementCount > 12) return a.textContent === b.textContent
      const left = a.outerHTML
      return left.length > 4000 ? a.textContent === b.textContent : left === b.outerHTML
    }
    /** A startup script that rebuilds what the settled DOM already has must keep the node it created. */
    const stoodIn = (parent: Node, node: Node): boolean => {
      if (!settling && !settledNode(node)) return false
      if (node instanceof DocumentFragment) {
        for (const child of [...node.childNodes]) if (stoodIn(parent, child) && child.parentNode === node) node.removeChild(child)
        return !node.childNodes.length
      }
      if (!(node instanceof Element) || node === document.documentElement || node === document.body || node === document.head) return false
      prepareNode(node)
      const put = (had: Element): boolean => {
        if (!had.parentNode || had === node) return false
        apply(realReplaceChild, had.parentNode, [node, had])
        rememberIds(node)
        return true
      }
      if (node.id) {
        const had = document.getElementById(node.id)
        if (had && had !== node) {
          // Same place: keep the node the script just made, so its handlers stay live.
          if (had.parentNode === parent) return put(had)
          // A remount is putting this id somewhere else. The settled twin must not stay behind.
          had.remove()
        }
      }
      if (!settling) return false
      if (parent instanceof Element || parent instanceof DocumentFragment) {
        const kids = parent.children
        for (let i = kids.length - 1; i >= 0; i--) {
          const child = kids[i]!
          if (child !== node && alike(child, node)) return put(child)
        }
      }
      return false
    }
    const realWrite = Document.prototype.write
    const realWriteln = Document.prototype.writeln
    const insertWritten = (doc: Document, html: string): void => {
      const current = doc.currentScript
      const parent = current?.parentNode ?? doc.body ?? doc.documentElement
      const marker = current ? current.nextSibling : null
      const tpl = doc.createElement('template')
      tpl.innerHTML = html
      const inserted: Node[] = []
      while (tpl.content.firstChild) {
        const node = tpl.content.firstChild
        if (stoodIn(parent, node)) {
          if (node.parentNode === tpl.content) tpl.content.removeChild(node)
          continue
        }
        parent.insertBefore(node, marker)
        if (settling) rememberIds(node)
        inserted.push(node)
      }
      for (const node of inserted) {
        const scripts = node instanceof HTMLScriptElement ? [node] : node instanceof Element ? [...node.querySelectorAll('script')] : []
        for (const old of scripts) {
          const next = doc.createElement('script')
          for (const { name, value } of [...old.attributes]) next.setAttribute(name, value)
          next.text = old.text
          old.replaceWith(next)
        }
      }
    }
    Document.prototype.write = function (...parts: string[]): void {
      if (writing) return apply(realWrite, this, parts)
      const html = written(parts)
      // After the settled DOM is in place, a script that writes must not open the document again.
      if (this.readyState !== 'loading') return insertWritten(this, html)
      apply(realWrite, this, [html])
    }
    Document.prototype.writeln = function (...parts: string[]): void {
      if (writing) return apply(realWriteln, this, parts)
      const html = written(parts) + '\n'
      if (this.readyState !== 'loading') return insertWritten(this, html)
      apply(realWrite, this, [html])
    }
    Object.defineProperty(Node.prototype, 'textContent', {
      ...realText,
      set(this: Node, value: unknown) {
        apply(realText.set!, this, [value])
        if (this instanceof HTMLScriptElement) rewriteScript(this)
        else if (this instanceof Element) prepareNode(this)
      },
    })
    Object.defineProperty(Element.prototype, 'innerHTML', {
      ...realHtml,
      set(this: Element, value: unknown) {
        const html = value == null ? '' : String(value)
        // The settled DOM already has what a startup script writes again.
        if (settling && apply(realHtml.get!, this, []) === html) return
        apply(realHtml.set!, this, [html])
        if (this instanceof HTMLScriptElement) rewriteScript(this)
      },
    })
    const scriptText = Object.getOwnPropertyDescriptor(HTMLScriptElement.prototype, 'text')
    if (scriptText?.set) {
      Object.defineProperty(HTMLScriptElement.prototype, 'text', {
        ...scriptText,
        set(this: HTMLScriptElement, value: unknown) {
          apply(scriptText.set!, this, [value])
          rewriteScript(this)
        },
      })
    }
    const insert = <T extends (...args: any[]) => any>(real: T, guard = false): T =>
      function (this: Node, ...args: any[]) {
        if (guard && (settling || args.some(arg => arg instanceof Node && settledNode(arg)))) {
          const nodes = args.filter((arg): arg is Node => arg instanceof Node)
          const fresh = nodes.filter(node => !stoodIn(this, node))
          if (nodes.length && !fresh.length) return nodes[0]
          args = [...fresh, ...args.filter(arg => !(arg instanceof Node))]
        }
        for (const arg of args) if (arg instanceof Node) prepareNode(arg)
        if (this instanceof HTMLScriptElement) rewriteScript(this)
        const result = apply(real, this, args)
        if (settling) for (const arg of args) if (arg instanceof Node) rememberIds(arg)
        return result
      } as T
    Node.prototype.appendChild = insert(Node.prototype.appendChild, true)
    Node.prototype.insertBefore = insert(Node.prototype.insertBefore, true)
    Node.prototype.replaceChild = insert(Node.prototype.replaceChild)
    Element.prototype.append = insert(Element.prototype.append, true)
    Element.prototype.prepend = insert(Element.prototype.prepend, true)
    Element.prototype.replaceChildren = insert(Element.prototype.replaceChildren)
    Element.prototype.before = insert(Element.prototype.before)
    Element.prototype.after = insert(Element.prototype.after)
    Element.prototype.replaceWith = insert(Element.prototype.replaceWith)
    const realAdjacent = Element.prototype.insertAdjacentHTML
    Element.prototype.insertAdjacentHTML = function (position: InsertPosition, text: string): void {
      if (!settling && !/id\s*=/.test(text)) return realAdjacent.call(this, position, text)
      const box = document.createElement('template')
      box.innerHTML = text
      const parent = position === 'beforebegin' || position === 'afterend' ? this.parentNode : this
      if (parent) for (const node of [...box.content.childNodes]) if (stoodIn(parent, node) && node.parentNode === box.content) box.content.removeChild(node)
      const kept = [...box.content.childNodes]
      if (kept.length) {
        realAdjacent.call(this, position, box.innerHTML)
        for (const node of kept) rememberIds(node)
      }
    }

    const near = new IntersectionObserver(seen => {
      for (const { target, isIntersecting } of seen) {
        if (!isIntersecting) continue
        near.unobserve(target)
        void fill(target as HTMLImageElement)
      }
    }, { rootMargin: '600px' })
    const waitingImages = new WeakSet<Element>()
    const pageAddress = (): string => here.href.split('#')[0]
    /** An empty src becomes the page address. That is not a picture. */
    const pictureUrl = (raw: unknown): string => {
      if (raw == null || raw === '') return ''
      const abs = absolute(raw)
      if (!isWeb(abs)) return ''
      const bare = abs.split('#')[0]
      return bare === pageAddress() || abs === here.href ? '' : abs
    }
    const fromSrcset = (set: string | null): string => {
      if (!set) return ''
      for (const part of set.split(',')) {
        const url = pictureUrl(part.trim().split(/\s+/)[0])
        if (url) return url
      }
      return ''
    }
    /** Where the picture is that the browser picked. It gives an address without a scheme as it was written. */
    const pictured = (img: HTMLImageElement): string =>
      pictureUrl(img.currentSrc)
      || pictureUrl(kept(img, 'src') ?? apply(realGet, img, ['src']))
      || pictureUrl(img.getAttribute('data-src') ?? img.getAttribute('data-thumb') ?? img.getAttribute('data-original') ?? img.getAttribute('data-lazy-src'))
      || fromSrcset(apply(realGet, img, ['srcset']) as string | null)
      || fromSrcset(img.getAttribute('data-srcset'))
    const showImage = (img: HTMLImageElement): void => {
      waitingImages.add(img)
      if (img.isConnected && img.getClientRects().length) near.observe(img)
      else if (img.isConnected) near.observe(img)
      else void fill(img)
    }
    async function fill(img: HTMLImageElement): Promise<void> {
      const set = apply(realGet, img, ['srcset']) as string | null
      const wanted = pictured(img)
      if (!isWeb(wanted)) return
      const found = await asset(wanted, 'raw')
      if (!found) {
        waitingImages.delete(img)
        img.dispatchEvent(new Event('error'))
        return
      }
      if (kept(img, 'src') === undefined) remember(img, 'src', apply(realGet, img, ['src']) as string ?? wanted)
      const picture = img.parentElement instanceof HTMLPictureElement ? [...img.parentElement.querySelectorAll('source')] : []
      if (set || picture.length) {
        // Same picture for every density, at the size the page asked for.
        const density = [set ?? '', ...picture.map(s => apply(realGet, s, ['srcset']) as string ?? '')].join(', ').split(/,\s+/).find(c => absolute(c.trim().split(/\s+/)[0]) === wanted)?.trim().split(/\s+/)[1] ?? ''
        for (const s of picture) setNow(s, 'srcset', `${found} ${density}`.trim())
        if (set) setNow(img, 'srcset', `${found} ${density}`.trim())
      }
      waitingImages.delete(img)
      setNow(img, 'src', found)
    }

    const media = async (el: Element, name: string, url: string): Promise<void> => {
      remember(el, name, url)
      let found = await asset(url, 'raw')
      // Fallback for large >48MB videos: progressive byte-range fetch for the first playable segments.
      if (!found && name === 'src' && (el instanceof HTMLMediaElement || el instanceof HTMLSourceElement)) {
        try {
          const chunks: Uint8Array[] = []
          const CHUNK = 2 * 1024 * 1024
          let mime = el instanceof HTMLVideoElement ? 'video/mp4' : 'audio/mpeg'
          for (let start = 0; start < 24 * 1024 * 1024; start += CHUNK) {
            const res = await (win.fetch as typeof fetch)(url, { headers: { range: `bytes=${start}-${start + CHUNK - 1}` } })
            if (res.status !== 206 && res.status !== 200) break
            mime = res.headers.get('content-type') || mime
            const buf = new Uint8Array(await res.arrayBuffer())
            if (!buf.length) break
            chunks.push(buf)
            if (res.status === 200 || buf.length < CHUNK) break
          }
          if (chunks.length) found = URL.createObjectURL(new Blob(chunks as BlobPart[], { type: mime }))
        } catch { /* unavailable */ }
      }
      if (!found || kept(el, name) !== url) return
      setNow(el, name, found)
      if (el instanceof HTMLSourceElement && el.parentElement instanceof HTMLMediaElement) el.parentElement.load()
    }

    /** Takes over an attribute that would load something; false leaves it to the browser. */
    function takeOver(el: Element, name: string, value: string): boolean {
      // The sum of the file as the site has it, not of the copy that runs here.
      if (name === 'integrity') return remember(el, name, value), true
      if (el instanceof HTMLScriptElement) return name === 'src' && (bring(el, 'src', value), true)
      if (el instanceof HTMLLinkElement) return name === 'href' && isWeb(absolute(value)) && (bring(el, 'href', value), true)
      if (el instanceof HTMLImageElement && name === 'src') {
        remember(el, 'src', value)
        waitingImages.add(el)
        // The page often adds the image, or its srcset, right after. An empty src is the page address.
        realSetTimeout(() => { if (kept(el, 'src') === value) showImage(el) }, 0)
        return Boolean(pictureUrl(value) || fromSrcset(apply(realGet, el, ['srcset']) as string | null))
      }
      if (el instanceof HTMLIFrameElement && (name === 'src' || name === 'srcdoc')) {
        remember(el, name, value)
        if (name === 'src' && cruftUrl(absolute(value))) return true
        setNow(el, `data-cb-${name}`, name === 'src' ? absolute(value) : value)
        embed(el)
        return true
      }
      if ((el instanceof HTMLMediaElement || el instanceof HTMLSourceElement) && (name === 'src' || name === 'poster') && isWeb(absolute(value))) {
        void media(el, name, absolute(value))
        return true
      }
      return false
    }
    // Sites also look for their own scripts and pictures by address, where here the copy's is.
    const byAddress = /\[\s*(?:src|href)\s*([*^$]?=)\s*("[^"]*"|'[^']*'|[\w-]+)\s*\]/gi
    const asWritten = (selector: unknown): string => String(selector).replace(byAddress, (all: string, how: string, value: string) =>
      `:is(${all},[data-cb-url${how === '=' && !/^["']?https?:/i.test(value) ? '$=' : how}${value}])`)
    for (const { prototype } of [Document, DocumentFragment, Element]) {
      for (const name of ['querySelector', 'querySelectorAll', 'matches', 'closest'] as const) {
        const real = (prototype as unknown as Bag)[name]
        if (real) (prototype as unknown as Bag)[name] = function (this: ParentNode, selector: unknown) { return apply(real, this, [asWritten(selector)]) }
      }
    }
    Element.prototype.setAttribute = function (name: string, value: string): void {
      if (!takeOver(this, String(name).toLowerCase(), String(value))) apply(realSet, this, [name, value])
    }
    Element.prototype.getAttribute = function (name: string): string | null {
      return kept(this, String(name).toLowerCase()) ?? (name === 'src' || name === 'href' ? apply(realGet, this, ['data-cb-url']) as string | null : null) ?? apply(realGet, this, [name]) as string | null
    }
    const property = (proto: object, name: string): void => {
      const real = Object.getOwnPropertyDescriptor(proto, name)!
      Object.defineProperty(proto, name, {
        ...real,
        get(this: Element) {
          const own = kept(this, name) ?? (apply(realGet, this, ['data-cb-url']) as string | null)
          return own !== null && own !== undefined ? absolute(own) : apply(real.get!, this, [])
        },
        set(this: Element, value: unknown) { if (!takeOver(this, name, String(value))) apply(real.set!, this, [value]) },
      })
    }
    for (const [proto, name] of [
      [HTMLScriptElement, 'src'], [HTMLLinkElement, 'href'], [HTMLImageElement, 'src'], [HTMLIFrameElement, 'src'], [HTMLIFrameElement, 'srcdoc'],
      [HTMLMediaElement, 'src'], [HTMLSourceElement, 'src'], [HTMLVideoElement, 'poster'],
    ] as const) property(proto.prototype, name)
    for (const { prototype } of [HTMLScriptElement, HTMLLinkElement]) {
      Object.defineProperty(prototype, 'integrity', {
        configurable: true, enumerable: true, get(this: Element) { return kept(this, 'integrity') ?? '' }, set(this: Element, value: unknown) { remember(this, 'integrity', String(value)) },
      })
    }
    // Every frame in the sandbox has an origin of its own, so a site cannot reach into the blank ones
    // it makes for itself. It gets a stand-in: this window, with a document to write to.
    const standIns = new WeakMap<HTMLIFrameElement, Bag>()
    const standIn = (el: HTMLIFrameElement): Bag => {
      let made = standIns.get(el)
      if (made) return made
      const doc = document.implementation.createHTMLDocument('')
      let written = ''
      const put = (...text: string[]): void => { written += text.join('') }
      Object.assign(doc, {
        open: () => { written = ''; return doc }, write: put, writeln: (...text: string[]) => put(...text, '\n'),
        close: () => { if (written) el.setAttribute('srcdoc', written) },
      })
      made = new Proxy(window as unknown as Bag, {
        get(target, key) {
          if (key === 'document') return doc
          if (key === 'parent' || key === 'top') return window
          if (key === 'frameElement') return el
          const v = Reflect.get(target, key, target)
          return typeof v === 'function' && !v.prototype ? v.bind(target) : v
        },
      })
      Object.defineProperty(doc, 'defaultView', { value: made })
      standIns.set(el, made)
      return made
    }
    for (const name of ['contentWindow', 'contentDocument'] as const) {
      const real = Object.getOwnPropertyDescriptor(HTMLIFrameElement.prototype, name)!
      Object.defineProperty(HTMLIFrameElement.prototype, name, {
        ...real,
        get(this: HTMLIFrameElement) {
          if (embedded.has(this) || !this.isConnected) return apply(real.get!, this, [])
          return name === 'contentWindow' ? standIn(this) : standIn(this).document
        },
      })
    }
    const complete = Object.getOwnPropertyDescriptor(HTMLImageElement.prototype, 'complete')!
    Object.defineProperty(HTMLImageElement.prototype, 'complete', { ...complete, get(this: HTMLImageElement) { return !waitingImages.has(this) && apply(complete.get!, this, []) } })
    const decode = HTMLImageElement.prototype.decode
    HTMLImageElement.prototype.decode = async function () {
      if (waitingImages.has(this)) await new Promise<void>((ok, no) => { this.addEventListener('load', () => ok(), { once: true }); this.addEventListener('error', () => no(new DOMException('', 'EncodingError')), { once: true }) })
      return apply(decode, this, [])
    }

    // What the sandbox refused is what the page really uses: the variant of a picture the browser
    // picked, the fonts and backgrounds its styles need. Those are fetched, and nothing else.
    const refusedStyles = new Set<string>()
    /** Addresses the site has nothing at: asking again is no use. */
    const missing = new Set<string>()
    let patching = 0
    /** How long the last look through all styles took: the next waits in proportion. */
    let patchCost = 0
    let reading = 0
    const onRefused = (event: SecurityPolicyViolationEvent): void => {
      event.stopImmediatePropagation()
      const url = event.blockedURI
      if (!isWeb(url) || !/^(?:img|font)-src/.test(event.effectiveDirective) || refusedStyles.has(url) || missing.has(url)) return
      if (event.effectiveDirective === 'font-src') {
        clearTimeout(reading)
        reading = realSetTimeout(() => { readFontRules(); lookForFonts() }, 20) as unknown as number
        return
      }
      refusedStyles.add(url)
      patching ||= realSetTimeout(patchStyles, Math.max(30, patchCost * 5)) as unknown as number
    }
    // Fonts, from styles or scripts. When one is refused the browser tries every other weight and
    // format of the family, so what it asked for says little: text on the page decides instead.
    interface Web { face: FontFace; family: string; weight: [number, number]; slanted: boolean; ranges: number[][]; swap(): Promise<void>; state: string }
    interface Wanted { families: string[]; weight: number; slanted: boolean; text: string }
    const RealFontFace = FontFace
    const { add, load, has, check } = document.fonts
    const scripted = new Map<FontFace, Web>()
    const fonts = new Set<Web>()
    const bare = (family: string): string => family.trim().replace(/^["']|["']$/g, '').toLowerCase()
    const weightOf = (w: string): number => (w === 'normal' ? 400 : w === 'bold' ? 700 : Number(w) || 400)
    /** The one address of a `src` this browser would choose. */
    const sourceOf = (src: string): string | undefined => {
      const all = [...src.matchAll(/url\(\s*(?:"([^"]+)"|'([^']+)'|([^)"']+))\s*\)(?:\s*format\(([^)]*)\))?/g)].map(m => ({ url: m[1] ?? m[2] ?? m[3], format: `${m[4] ?? ''} ${m[1] ?? m[2] ?? m[3]}` }))
      return (all.find(u => /woff2/.test(u.format)) ?? all.find(u => !/embedded-opentype|\.eot|svg/.test(u.format)))?.url
    }
    /** `name` as it was given: `face.family` puts quotes around a name of two words, and a face made with those is never used. */
    const web = (face: FontFace, url: string, name: string): Web => {
      let ready: Promise<void> | null = null
      const [from, to] = face.weight.split(' ').map(weightOf)
      const entry: Web = {
        face, family: bare(name), weight: [from, to ?? from], slanted: /italic|oblique/.test(face.style), state: 'unloaded',
        ranges: [...face.unicodeRange.matchAll(/U\+([0-9a-f?]+)(?:-([0-9a-f]+))?/gi)].map(m => [parseInt(m[1].replace(/\?/g, '0'), 16), parseInt(m[2] ?? m[1].replace(/\?/g, 'f'), 16)]),
        swap: () => ready ??= (async () => {
          entry.state = 'loading'
          try {
            const found = await asset(url, 'font')
            if (!found) throw new DOMException('A network error occurred.', 'NetworkError')
            const { weight, style, stretch, unicodeRange, featureSettings, display } = face
            const real = new RealFontFace(name, await (await realFetch(found)).arrayBuffer(), { weight, style, stretch, unicodeRange, featureSettings, display })
            await real.load()
            if (fonts.has(entry)) apply(add, document.fonts, [real])
            entry.state = 'loaded'
          } catch (err) { entry.state = 'error'; throw err }
        })(),
      }
      return entry
    }
    win.FontFace = function (family: string, source: string | BufferSource, options?: FontFaceDescriptors) {
      const face = new RealFontFace(family, source, options)
      const url = typeof source === 'string' ? sourceOf(source) : undefined
      if (!url || !isWeb(absolute(url))) return face
      const entry = web(face, absolute(url), family)
      scripted.set(face, entry)
      Object.defineProperty(face, 'load', { value: () => entry.swap().then(() => face) })
      Object.defineProperty(face, 'status', { get: () => entry.state })
      return face
    }
    win.FontFace.prototype = RealFontFace.prototype
    /** For each family, the face nearest in weight and slant; one per range of characters. */
    const due = ({ families, weight, slanted, text }: Wanted): Web[] => {
      const best = new Map<string, [number, Web]>()
      for (const f of fonts) {
        if (!families.includes(f.family)) continue
        const off = weight < f.weight[0] ? f.weight[0] - weight : weight > f.weight[1] ? weight - f.weight[1] : 0
        const distance = off + (off && (weight > 500) !== (f.weight[0] > weight) ? 0.5 : 0) + (f.slanted === slanted ? 0 : 10_000)
        const key = `${f.family} ${f.face.unicodeRange}`
        if (distance < (best.get(key)?.[0] ?? Infinity)) best.set(key, [distance, f])
      }
      const codes = [...new Set(text)].map(c => c.codePointAt(0)!)
      return [...best.values()].map(b => b[1]).filter(f => codes.some(c => f.ranges.some(([from, to]) => c >= from && c <= to)))
    }
    const seenRules = new WeakSet<CSSRule>()
    const readFontRules = (): void => {
      const visit = (rules: CSSRuleList): void => {
        for (const rule of rules) {
          if (rule instanceof CSSFontFaceRule) {
            if (seenRules.has(rule)) continue
            seenRules.add(rule)
            const get = (n: string): string => rule.style.getPropertyValue(n)
            const url = sourceOf(get('src'))
            if (!url || !isWeb(url)) continue
            const name = get('font-family').replace(/^["']|["']$/g, '')
            fonts.add(web(new RealFontFace(name, 'local("")', {
              weight: get('font-weight') || 'normal', style: get('font-style') || 'normal', stretch: get('font-stretch') || 'normal', unicodeRange: get('unicode-range') || 'U+0-10FFFF', display: 'swap',
            }), url, name))
          } else if ((rule as CSSGroupingRule).cssRules?.length && !(rule instanceof CSSStyleRule)) visit((rule as CSSGroupingRule).cssRules)
        }
      }
      for (const root of [document, ...shadows]) for (const sheet of [...root.styleSheets, ...root.adoptedStyleSheets]) try { visit(sheet.cssRules) } catch { /* not ours */ }
    }
    const wantedBy = (style: CSSStyleDeclaration, text: string): Wanted =>
      ({ families: style.fontFamily.split(',').map(bare), weight: weightOf(style.fontWeight), slanted: style.fontStyle !== 'normal', text })
    let looking = 0
    const lookForFonts = (): void => {
      if (looking) return
      looking = realSetTimeout(() => {
        looking = 0
        if (![...fonts].some(f => f.state === 'unloaded')) return
        const texts = new Map<string, Wanted>()
        const read = (el: Element, text: string, pseudo?: string): void => {
          const style = getComputedStyle(el, pseudo)
          const key = `${style.fontFamily}|${style.fontWeight}|${style.fontStyle}`
          const known = texts.get(key)
          if (known) known.text += text
          else texts.set(key, wantedBy(style, text))
        }
        for (const root of [document.body, ...shadows]) {
          if (!root) continue
          const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
          for (let n = walker.nextNode(), i = 0; n && i < 4000; n = walker.nextNode(), i++) if (n.nodeValue!.trim() && n.parentElement?.getClientRects().length) read(n.parentElement, n.nodeValue!)
          for (const el of root.querySelectorAll('input,textarea,select')) read(el, 'a')
          // Icon fonts write through ::before.
          for (const el of [...root.querySelectorAll('i,span,button,a,[class*="icon" i]')].slice(0, 1500)) {
            for (const pseudo of ['::before', '::after']) {
              const { content } = getComputedStyle(el, pseudo)
              if (/^"[\s\S]+"$/.test(content)) read(el, content.slice(1, -1), pseudo)
            }
          }
        }
        for (const wanted of texts.values()) for (const f of due(wanted)) void f.swap().catch(() => {})
      }, 200) as unknown as number
    }
    const asked = (font: string, text: string): Web[] => {
      readFontRules()
      const { style } = document.createElement('i')
      style.font = font
      return due(wantedBy(style, text))
    }
    Object.assign(document.fonts, {
      add(face: FontFace) {
        const entry = scripted.get(face)
        if (!entry) return apply(add, document.fonts, [face])
        fonts.add(entry)
        lookForFonts()
        return document.fonts
      },
      has: (face: FontFace) => fonts.has(scripted.get(face)!) || apply(has, document.fonts, [face]),
      check: (font: string, text = ' ') => !asked(font, text).some(f => f.state !== 'loaded') && apply(check, document.fonts, [font, text]),
      async load(font: string, text = ' ') {
        const faces = asked(font, text)
        await Promise.all(faces.map(f => f.swap()))
        return faces.length ? faces.map(f => f.face) : apply(load, document.fonts, [font, text])
      },
    })
    function patchStyles(): void {
      patching = 0
      const began = performance.now()
      patchRefused()
      patchCost = Math.min(200, performance.now() - began)
    }
    function patchRefused(): void {
      // One that is refused again is in use again: a list drawn anew, say.
      const urls = [...refusedStyles]
      refusedStyles.clear()
      if (!urls.length) return
      const uses = new Map<string, CSSStyleRule[]>()
      const visit = (rules: CSSRuleList): void => {
        for (const rule of rules) {
          const inner = (rule as CSSGroupingRule).cssRules
          if (rule instanceof CSSFontFaceRule) continue
          if ((rule as CSSStyleRule).style) {
            const text = inner?.length ? (rule as CSSStyleRule).style.cssText : rule.cssText
            for (const [, url] of text.matchAll(/url\("([^"]+)"\)/g)) {
              const list = uses.get(url)
              if (list) list.push(rule as CSSStyleRule)
              else uses.set(url, [rule as CSSStyleRule])
            }
          }
          if (inner?.length) visit(inner)
        }
      }
      const roots: Array<Document | ShadowRoot> = [document, ...shadows]
      for (const root of roots) for (const sheet of [...root.styleSheets, ...root.adoptedStyleSheets]) try { visit(sheet.cssRules) } catch { /* not ours */ }
      for (const url of urls) {
        const rules = [...uses].filter(([u]) => u.split('#')[0] === url).flatMap(([u, list]) => list.map(rule => ({ u, rule })))
        const inline = roots.flatMap(r => [...r.querySelectorAll<HTMLElement>('[style*="url("]')]).filter(el => el.style.cssText.includes(url))
        if (!rules.length && !inline.length) continue // an <img>, handled by its own error
        void asset(url, 'raw').then(found => {
          if (!found) return void missing.add(url)
          const swap = (style: CSSStyleDeclaration): void => {
            for (const name of [...style]) {
              const value = style.getPropertyValue(name)
              if (value.includes(url)) style.setProperty(name, value.replaceAll(url, found), style.getPropertyPriority(name))
            }
          }
          for (const { rule } of rules) swap(rule.style)
          for (const el of inline) swap(el.style)
        }).catch(() => {})
      }
    }
    const onLoadError = (event: Event): void => {
      const el = event.target
      // The page still reads `src` as the site address. The file itself is a blob once it arrived.
      if (el instanceof HTMLImageElement && isWeb(pictured(el)) && !(apply(realGet, el, ['src']) as string | null)?.startsWith('blob:')) {
        if (!event.isTrusted) return
        event.stopImmediatePropagation()
        showImage(el)
      }
      if (el instanceof HTMLScriptElement) {
        const raw = kept(el, 'src') ?? apply(realGet, el, ['data-cb-url']) as string | null ?? apply(realGet, el, ['src']) as string | null
        if (raw && isWeb(absolute(raw)) && !(apply(realGet, el, ['src']) as string | null)?.startsWith('blob:')) {
          // bring() already tried this address. Asking again on the error it raises never ends.
          if (triedScripts.get(el) === raw) return
          event.stopImmediatePropagation()
          bring(el, 'src', raw)
        }
      }
    }

    // ---- Embedded documents: each its own sandbox, answering to the same view ----
    let frames = 0
    const embedded = new WeakMap<HTMLIFrameElement, number>()
    function embed(el: HTMLIFrameElement): void {
      const url = apply(realGet, el, ['data-cb-src']) as string | null
      const inline = apply(realGet, el, ['data-cb-srcdoc']) as string | null
      if (inline === null && (!url || !isWeb(url))) return
      const index = embedded.get(el) ?? frames++
      embedded.set(el, index)
      const sandbox = kept(el, 'sandbox') ?? apply(realGet, el, ['sandbox']) as string | null
      /** The site forbade scripts in there. */
      const still = sandbox !== null && !sandbox.includes('allow-scripts')
      if (sandbox !== null) remember(el, 'sandbox', sandbox)
      const { port1, port2 } = new MessageChannel()
      const connect = (): void => {
        el.removeEventListener('load', connect)
        el.contentWindow?.postMessage('cb-port', '*', [port1])
        post({ t: 'child', frame: [...frame, index], url: inline === null ? url : here.href, inline, from: here.href, still, port: port2 }, [port2])
      }
      apply(realAdd, el, ['load', connect])
      setNow(el, 'sandbox', 'allow-scripts allow-forms allow-pointer-lock')
      setNow(el, 'srcdoc', start.boot)
    }

    const shadows = new Set<ShadowRoot>()
    const attachShadow = Element.prototype.attachShadow
    Element.prototype.attachShadow = function (init) {
      const root = apply(attachShadow, this, [init]) as ShadowRoot
      shadows.add(root)
      watch.observe(root, { childList: true, subtree: true })
      return root
    }
    /** Things that arrived as markup (innerHTML, clones) rather than through the calls above. */
    const adopt = (node: Node): void => {
      if (!(node instanceof Element)) return
      hideCruft(node)
      for (const el of [node, ...node.querySelectorAll('iframe,img,link[rel~="stylesheet" i],video,audio,source,meta[data-cb-refresh]')]) {
        if (el instanceof HTMLIFrameElement) {
          for (const name of ['src', 'srcdoc'] as const) {
            const raw = apply(realGet, el, [name]) as string | null
            if (raw !== null && raw !== start.boot && !embedded.has(el)) setNow(el, `data-cb-${name}`, name === 'src' ? absolute(raw) : raw)
          }
          const src = apply(realGet, el, ['data-cb-src']) as string | null ?? apply(realGet, el, ['src']) as string | null
          if (!embedded.has(el) && !(src && cruftUrl(absolute(src)))) embed(el)
        } else if (el instanceof HTMLImageElement) {
          // It was refused before it was in the page, where nobody hears of that.
          if (!waitingImages.has(el) && !(el.complete && el.naturalWidth) && pictured(el)) showImage(el)
        } else if (el instanceof HTMLLinkElement) {
          const href = apply(realGet, el, ['href']) as string | null
          if (href && isWeb(absolute(href)) && !kept(el, 'href')) bring(el, 'href', href)
        } else if (el instanceof HTMLMediaElement || el instanceof HTMLSourceElement) {
          for (const name of ['src', 'poster']) {
            const raw = apply(realGet, el, [name]) as string | null
            if (raw && isWeb(absolute(raw)) && !kept(el, name)) void media(el, name, absolute(raw))
          }
        } else if (el instanceof HTMLMetaElement && el.hasAttribute('data-cb-refresh')) {
          const [, wait, url] = /^\s*([\d.]+)\s*[;,]?\s*(?:url\s*=\s*)?["']?([^"']*)/i.exec(el.content) ?? []
          if (wait && url) realSetTimeout(() => go(url), Number(wait) * 1000)
        }
      }
    }
    let changes = 0
    const watch = new MutationObserver(records => {
      changes += records.length
      if (fonts.size) lookForFonts()
      const added = new Set<Node>()
      for (const r of records) for (const node of r.addedNodes) added.add(node)
      // What came inside something else that came is looked at with that. These scan the whole page: once for all.
      for (const node of added) if (!node.parentNode || !added.has(node.parentNode)) adopt(node)
      applyHides()
      unlockWall()
      scheduleLook()
    })

    // ---- Anchors ----
    const secretText = start.secretSelectors.join(',')
    const wasPassword = new WeakSet<Element>()
    const parentOf = (n: Node): Node | null => n.parentNode ?? (n instanceof ShadowRoot ? n.host : null)
    const secret = (el: Element): boolean => {
      for (let n: Node | null = el; n; n = parentOf(n)) {
        if (n instanceof HTMLInputElement && n.type === 'password') wasPassword.add(n)
        if (n instanceof Element && (wasPassword.has(n) || n.matches(secretText))) return true
      }
      return false
    }
    const label = (el: Element): string => (el instanceof HTMLInputElement || (el as HTMLElement).isContentEditable || secret(el) || el.querySelector(secretText) ? '' : (el.textContent ?? '').replace(/\s+/g, ' ').trim().slice(0, 40))
    const GENERATED = /^(?::r|radix-|headlessui-|react-|ember\d|mui-)|\d{4,}/

    const hrefCue = (el: Element): string | undefined => {
      const link = el instanceof HTMLAnchorElement ? el : el.closest('a[href]')
      if (!link) return undefined
      const raw = apply(realGet, link, ['href']) as string | null
      if (!raw || raw === '#' || raw === '/' || /^javascript:/i.test(raw)) return undefined
      try {
        const u = new URL(raw, baseOf())
        const path = `${u.pathname}${u.search}`
        return path.length > 1 && path.length <= 140 ? path : undefined
      } catch { return undefined }
    }

    /** `bare`: without any of the page's words, for what is said all the time. */
    function anchorOf(el: Element, bare = false): Anchor {
      const root = el.getRootNode()
      const steps: string[] = []
      let from = ''
      for (let cur: Element | null = el; cur && cur !== document.body && cur !== document.documentElement; cur = cur.parentElement) {
        if (cur !== el && cur.id && !GENERATED.test(cur.id)) { from = `#${CSS.escape(cur.id)}`; break }
        const { parentNode, localName } = cur as Element
        if (!parentNode) break
        const twins = [...(parentNode as ParentNode).children].filter(c => c.localName === localName)
        steps.unshift(`${CSS.escape(localName)}:nth-of-type(${twins.indexOf(cur) + 1})`)
      }
      const inShadow = root instanceof ShadowRoot
      const path = [from || (inShadow ? '' : el === document.documentElement ? 'html' : 'body'), ...steps].filter(Boolean).join('>')
      const a: Anchor = { tag: el.localName, path }
      const attr = (n: string): string | null => apply(realGet, el, [n]) as string | null
      if (el.id && !GENERATED.test(el.id)) a.id = el.id
      if (attr('data-testid')) a.testId = attr('data-testid')!
      if (inShadow) a.host = anchorOf(root.host, bare)
      if (!a.id && !a.testId) {
        const cue = hrefCue(el)
        if (cue) a.href = cue
      }
      if (bare) return a
      if (attr('name')) a.name = attr('name')!
      if (attr('aria-label') && !secret(el)) a.label = attr('aria-label')!.slice(0, 80)
      const text = a.id ? '' : label(el)
      if (text) a.text = text
      return a
    }

    function find(a: Anchor): Element | null {
      const scope = a.host ? find(a.host)?.shadowRoot : document
      if (!scope) return null
      if (a.id) {
        const el = scope.getElementById(a.id)
        if (el) return el
      }
      const tag = CSS.escape(a.tag)
      const unique = (selector: string): Element | null => {
        const all = scope.querySelectorAll(selector)
        return all.length === 1 ? all[0] : null
      }
      if (a.testId) {
        const el = unique(`${tag}[data-testid="${CSS.escape(a.testId)}"]`)
        if (el) return el
      }
      let there: Element | null = null
      try { there = scope.querySelector(a.path) } catch { /* not a path this browser reads */ }
      if (there && there.localName === a.tag && (!a.text || label(there) === a.text) && (!a.href || hrefCue(there) === a.href)) return there
      if (a.href) {
        const link = unique(`a[href$="${CSS.escape(a.href)}"]`)
        if (link) {
          if (link.localName === a.tag) return link
          const inside = link.querySelector(tag)
          if (inside) return inside
        }
      }
      if (a.label) {
        const el = unique(`${tag}[aria-label="${CSS.escape(a.label)}"]`)
        if (el) return el
      }
      if (a.name) {
        const el = unique(`${tag}[name="${CSS.escape(a.name)}"]`)
        if (el) return el
      }
      if (a.text) {
        const same = [...scope.querySelectorAll(tag)].filter(e => label(e) === a.text)
        if (same.length === 1) return same[0]
      }
      return there?.localName === a.tag ? there : null
    }

    // ---- What this person does ----
    const newId = (): string => { const b = new Uint8Array(9); trueRandom(b); return btoa(String.fromCharCode(...b)).replace(/\+/g, '-').replace(/\//g, '_') }
    let replaying = false
    const say = (kind: 'op' | 'draft', o: Omit<PageOp, 'pageId'> & { from?: number }): void => post({ t: kind, op: { ...o, pageId: page.id, ...(frame.length ? { frame } : {}) } })
    /** The event's handlers, and what they start, count as caused by the action. */
    const causes = (id: string): void => {
      op = id
      mine = true
      realSetTimeout(() => { if (op === id) { op = null; mine = false } }, 0)
    }
    const targetOf = (event: Event): Element | null => {
      const t = event.composedPath()[0]
      return t instanceof Element ? t : t instanceof Node ? t.parentElement : null
    }
    const editable = (el: Element | null): HTMLElement | null => {
      if (el instanceof HTMLTextAreaElement) return el
      if (el instanceof HTMLInputElement) return /^(?:button|submit|reset|checkbox|radio|file|image|range|color)$/.test(el.type) ? null : el
      if (!(el instanceof HTMLElement) || !el.isContentEditable) return null
      let host: HTMLElement = el
      while (host.parentElement?.isContentEditable) host = host.parentElement
      return host
    }
    const textOf = (el: HTMLElement): string => (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement ? el.value : el.textContent ?? '')

    // One entry per stretch of typing. Letters go to the others at once; the log gets the result.
    interface Edit { id: string; el: HTMLElement; at: Anchor; base: string; /** The same without what others are still typing: their letters come with their own entries. */ agreed: string; /** How much of the log this copy had. */ seen: number; timer: number; since: number }
    let edit: Edit | null = null
    const before = new WeakMap<HTMLElement, string>()
    const PAUSE_MS = 900
    let latest = 0
    const MAX_BASE = 500
    const basis = (e: Edit): { base?: string; seen: number } => ({ seen: e.seen, ...(e.agreed.length <= MAX_BASE ? { base: e.agreed } : {}) })
    const LONGEST_MS = 15_000
    const change = (e: Edit): { pos: number; cut: number; text: string } => {
      const value = textOf(e.el)
      let pos = 0
      while (pos < value.length && pos < e.base.length && value[pos] === e.base[pos]) pos++
      let end = 0
      while (end < value.length - pos && end < e.base.length - pos && value[value.length - 1 - end] === e.base[e.base.length - 1 - end]) end++
      return { pos, cut: e.base.length - pos - end, text: value.slice(pos, value.length - end) }
    }
    const finish = (): void => {
      if (!edit) return
      const e = edit
      edit = null
      clearTimeout(e.timer)
      const c = change(e)
      before.set(e.el, textOf(e.el))
      if (!c.cut && !c.text) return post({ t: 'nothing', opId: e.id })
      say('op', { opId: e.id, kind: 'text', at: e.at, ...basis(e), ...c })
      typed(e, c)
    }
    /** Watching only: the page scrolls, and nothing else happens to it. */
    let may = { act: true, secrets: true, refuse: false }

    // ---- Pointing at something that should go, be blurred, or be clipped to the Synthesis Board ----
    let picking = false
    let pickMode: 'hide' | 'blur' | 'clip' = 'hide'
    /** When someone last did something here, other than what is repeated from before. */
    let actedAt = -Infinity
    let picked: Element | null = null
    const pick = (on: boolean, mode: 'hide' | 'blur' | 'clip' = 'hide'): void => {
      picking = on
      pickMode = mode
      picked = null
      if (!on) post({ t: 'picking', box: null })
    }
    /** A pop-up goes as a whole, not the word in it that was hit. */
    const wholeOf = (el: Element): Element => layerOf(el, /^(?:fixed|sticky)$/) ?? el
    const above = (n: Element): Element | null => n.parentElement ?? (n.getRootNode() as ShadowRoot).host ?? null
    /** What lies over the page and holds this. */
    const layerOf = (el: Element, positions: RegExp): Element | null => {
      for (let n: Element | null = el; n && !contentRoot(n); n = above(n)) {
        if (n.matches('[role="dialog"],[role="alertdialog"],dialog,[aria-modal="true"]') || positions.test(getComputedStyle(n).position)) return n
      }
      return null
    }
    /** Something every copy has. A position only where there is no name. */
    const selectorOf = (el: Element): string => {
      const { id, testId, path } = anchorOf(el, true)
      const only = (selector: string): boolean => document.querySelectorAll(selector).length === 1
      if (id && only(`#${CSS.escape(id)}`)) return `#${CSS.escape(id)}`
      const named = testId ? `[data-testid="${CSS.escape(testId)}"]` : ''
      return named && only(named) ? named : path
    }
    const onPick = (event: Event): void => {
      event.preventDefault()
      event.stopImmediatePropagation()
      if (event instanceof KeyboardEvent) return event.key === 'Escape' ? pick(false) : undefined
      if (event.type === 'pointermove' || event.type === 'pointerdown') {
        const el = targetOf(event)
        picked = el && !contentRoot(el) ? wholeOf(el) : null
        const box = picked?.getBoundingClientRect()
        post({ t: 'picking', box: box ? { x: box.x, y: box.y, width: box.width, height: box.height } : null })
      } else if (event.type === 'click' && picked) {
        if (pickMode === 'clip') {
          const text = ((picked as HTMLElement).innerText || picked.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 600)
          const heading = picked.querySelector('h1,h2,h3,h4,[role="heading"],a[href]')
          const title = ((heading as HTMLElement | null)?.innerText || picked.getAttribute('aria-label') || text.split('\n')[0] || document.title || here.href).replace(/\s+/g, ' ').trim().slice(0, 120)
          const img = picked.querySelector('img') as HTMLImageElement | null
          let image = img ? (apply(realGet, img, ['data-cb-src']) as string | null) || img.src || '' : ''
          // Best-effort inline small thumbnail via 2D canvas so thumbnails render crisply in the Board without hotlinking.
          if (img && img.complete && img.naturalWidth > 0 && img.naturalHeight > 0) {
            try {
              const scale = Math.min(1, 220 / Math.max(img.naturalWidth, img.naturalHeight))
              const c = document.createElement('canvas')
              c.width = Math.max(1, Math.round(img.naturalWidth * scale))
              c.height = Math.max(1, Math.round(img.naturalHeight * scale))
              const ctx = c.getContext('2d')
              if (ctx) {
                ctx.drawImage(img, 0, 0, c.width, c.height)
                const thumb = c.toDataURL('image/webp', 0.72)
                if (thumb.startsWith('data:image/') && thumb.length <= 48_000) image = thumb
              }
            } catch { /* tainted canvas: keep URL */ }
          }
          const link = picked instanceof HTMLAnchorElement ? picked : picked.querySelector('a[href]')
          const href = link ? absolute(apply(realGet, link, ['href']) || here.href) : here.href
          const metaTags = [...document.querySelectorAll('script[type="application/ld+json"], meta[property^="og:"], meta[property^="product:"]')]
            .slice(0, 12).map(n => n.outerHTML).join('\n').slice(0, 24_000)
          const okImage = image.startsWith('data:image/') || isWeb(image) ? image : ''
          post({ t: 'clipped', card: { url: isWeb(href) ? href : here.href, title, text, image: okImage, structuredHtml: metaTags, anchor: anchorOf(picked) } })
        } else {
          const label = ((picked as HTMLElement).innerText || picked.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim().slice(0, 80)
          post({ t: 'picked', selector: selectorOf(picked), label, mode: pickMode })
        }
        pick(false)
      }
    }

    /** Enough of what shows to tell whether another copy shows the same. */
    const sumUp = (): Sum => {
      const lines = new Set<string>()
      const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT)
      for (let n = walker.nextNode(), i = 0; n && i < 6000 && lines.size < 400; n = walker.nextNode(), i++) {
        const text = n.nodeValue!.replace(/\s+/g, ' ').trim()
        if (text.length > 2 && n.parentElement?.getClientRects().length && !secret(n.parentElement)) lines.add(digest(new TextEncoder().encode(text)))
      }
      return { lines: [...lines], over: coverings().map(c => c.text).filter(Boolean) }
    }
    let spotlightMode = false
    let spotlightClick = false
    let warnedWatching = false
    const onAny = (event: Event): void => {
      if (picking && event.isTrusted) return onPick(event)
      if ((event.type === 'click' || event.type === 'submit') && checkActionGuard(event)) return
      if (event.type === 'pointermove') return
      if (event.isTrusted) actedAt = performance.now()
      // Non-destructive spotlight ping: Alt+Click (or Spotlight toggle) highlights without clicking.
      if (event.isTrusted && (spotlightMode || (event instanceof MouseEvent && event.altKey && (event.type === 'pointerdown' || event.type === 'mousedown' || event.type === 'click')) || (spotlightClick && /^(?:pointerup|mouseup|click)$/.test(event.type)))) {
        if (event.type === 'pointerdown') spotlightClick = true
        if (event.type === 'click') spotlightClick = false
        if (/^(?:pointerdown|pointerup|mousedown|mouseup|click)$/.test(event.type)) {
          event.preventDefault()
          event.stopImmediatePropagation()
          return
        }
      }
      if (may.act || replaying || !event.isTrusted) return
      if (event instanceof KeyboardEvent && /^(?:Arrow|Page|Home|End|Tab)/.test(event.key)) return
      event.preventDefault()
      event.stopImmediatePropagation()
      if (event.type === 'click' && !warnedWatching) {
        warnedWatching = true
        post({ t: 'watching' })
      }
    }
    const onBeforeInput = (event: Event): void => {
      if (replaying || !event.isTrusted) return
      const el = editable(targetOf(event))
      if (el && !may.secrets && secret(el)) {
        event.preventDefault()
        return post({ t: 'secret-refused' })
      }
      if (el && edit?.el !== el) before.set(el, textOf(el))
    }
    const onInput = (event: Event): void => {
      if (replaying || !event.isTrusted) return
      const el = editable(targetOf(event))
      if (!el) return
      if (secret(el) || (el.isContentEditable && el.querySelector(secretText))) return post({ t: 'secret', url: here.href })
      if (edit?.el !== el) {
        finish()
        const base = before.get(el) ?? ''
        edit = { id: newId(), el, at: anchorOf(el), base, agreed: agreedIn(el, base), seen: latest, timer: 0, since: performance.now() }
      }
      const e = edit!
      causes(e.id)
      clearTimeout(e.timer)
      if (performance.now() - e.since > LONGEST_MS) return finish()
      e.timer = realSetTimeout(finish, PAUSE_MS) as unknown as number
      say('draft', { opId: e.id, kind: 'text', at: e.at, ...basis(e), ...change(e) })
    }
    // ---- Drags: on whiteboards, maps and sliders ----
    interface Drag { id: string; el: Element; at: Anchor; px?: Px; box: DOMRect; path: number[]; told: number; timer: number; moving: boolean }
    let drag: Drag | null = null
    let moveHandlers = 0
    let justDragged = false
    /** Big surfaces keep the size of what is drawn; small ones, like sliders, the proportion. */
    const inPixels = (r: DOMRect): boolean => r.width > 240 && r.height > 120
    const PLACE = /-?\d{1,3}\.\d{2,}[,/]-?\d{1,3}\.\d{2,}/
    /** A map says so in its names, or writes where it is into the address. */
    const isMap = (el: Element): boolean => {
      const named = el.closest('[class*="map" i],[id*="map" i],.gm-style,[aria-roledescription="map" i],[aria-label="map" i]')
      return Boolean(named && named !== document.body && named !== document.documentElement) || (PLACE.test(here.href) && inPixels(el.getBoundingClientRect()) && (el instanceof HTMLCanvasElement || surfaceOf(el).querySelector('canvas') !== null))
    }
    /**
     * What a place in an element is measured by. A map moves and stretches its drawing while it zooms, and
     * draws beyond what shows: the window it shows through stays, so that counts.
     */
    const placeOf = (el: Element): { box: DOMRect; px?: Px } => {
      const r = el.getBoundingClientRect()
      if (!inPixels(r)) return { box: r }
      const px = isMap(el) ? 'middle' : 'corner'
      for (let n = el.parentElement; n && n !== document.body; n = n.parentElement) {
        const { overflowX, overflowY } = getComputedStyle(n)
        if (![overflowX, overflowY].every(o => o === 'hidden' || o === 'clip')) continue
        const box = n.getBoundingClientRect()
        if (!inPixels(box)) continue
        const shared = Math.max(0, Math.min(r.right, box.right) - Math.max(r.left, box.left)) * Math.max(0, Math.min(r.bottom, box.bottom) - Math.max(r.top, box.top))
        return shared > 0.6 * box.width * box.height ? { box, px } : { box: r, px }
      }
      return { box: r, px }
    }
    const cents = (v: number): number => Math.round(v * 100) / 100
    const spotIn = (e: MouseEvent, r: DOMRect, px?: Px): [number, number] => px ? [cents(e.clientX - r.left - (px === 'middle' ? r.width / 2 : 0)), cents(e.clientY - r.top - (px === 'middle' ? r.height / 2 : 0))]
      : [Math.round((e.clientX - r.left) / (r.width || 1) * 1000) / 1000, Math.round((e.clientY - r.top) / (r.height || 1) * 1000) / 1000]
    const onDown = (e: PointerEvent): void => {
      drag = null
      const el = targetOf(e)
      if (replaying || !e.isTrusted || e.button !== 0 || !el || editable(el) || el instanceof HTMLSelectElement) return
      // Pieces of a map differ between copies, what holds them does not.
      const held = isMap(el) ? surfaceOf(el) : el
      const { box, px } = placeOf(held)
      drag = { id: newId(), el, at: anchorOf(held), px, box, path: spotIn(e, box, px), told: 0, timer: 0, moving: false }
      causes(drag.id)
    }
    const tellDrag = (d: Drag): void => {
      d.timer = 0
      const path = d.path.slice(d.told)
      if (path.length) say('draft', { opId: d.id, kind: 'drag', at: d.told ? undefined : d.at, px: d.px, from: d.told, path })
      d.told = d.path.length
    }
    const onMove = (e: PointerEvent): void => {
      const d = drag
      if (!d || !e.isTrusted || !(e.buttons & 1)) return
      const spot = spotIn(e, d.box, d.px)
      if (!d.moving) {
        const far = Math.hypot((spot[0] - d.path[0]) * (d.px ? 1 : d.box.width), (spot[1] - d.path[1]) * (d.px ? 1 : d.box.height))
        if (far < 4) return
        // Selecting text is private.
        if (!moveHandlers || !getSelection()!.isCollapsed) return void (drag = null)
        finish()
        d.moving = true
      }
      causes(d.id)
      if (d.path.length < 8000) d.path.push(...spot)
      d.timer ||= realSetTimeout(tellDrag, 40, d) as unknown as number
    }
    const onUp = (e: PointerEvent): void => {
      const d = drag
      drag = null
      if (!d?.moving || !e.isTrusted) return
      clearTimeout(d.timer)
      causes(d.id)
      justDragged = true
      realSetTimeout(() => { justDragged = false }, 0)
      say('op', { opId: d.id, kind: 'drag', at: d.at, px: d.px, path: d.path })
    }
    // ---- The wheel, where the page itself does something with it: zooming a map ----
    interface Turn { id: string; at: Anchor; px?: Px; x: number; y: number; mods: number; path: number[]; told: number; began: number; last: number; spot: [number, number]; timer: number; end: number }
    let turning: Turn | null = null
    let scrolledAt = -Infinity
    /** A page that scrolls by itself shows that soon after the wheel moved. */
    const SCROLLS_MS = 120
    const TURN_PAUSE_MS = 250
    const wheelFields = (t: Turn): Pick<PageOp, 'opId' | 'kind' | 'px' | 'x' | 'y'> & { mods?: number } => ({ opId: t.id, kind: 'wheel', px: t.px, x: t.x, y: t.y, ...(t.mods ? { mods: t.mods } : {}) })
    const tellTurn = (t: Turn): void => {
      t.timer = 0
      if (scrolledAt >= t.began) return
      const path = t.path.slice(t.told)
      if (path.length) say('draft', { ...wheelFields(t), at: t.at, from: t.told, path })
      t.told = t.path.length
    }
    const endTurn = (): void => {
      const t = turning
      turning = null
      if (!t) return
      realClearTimeout(t.timer)
      realClearTimeout(t.end)
      // It was only another way to scroll, and that is everyone's own.
      if (scrolledAt >= t.began) return t.told ? post({ t: 'nothing', opId: t.id }) : undefined
      say('op', { ...wheelFields(t), at: t.at, path: t.path })
    }
    /** Pieces of a map come and go; what holds them stays. */
    const surfaceOf = (el: Element): Element => {
      let found: Element | null = null
      let box: DOMRect | null = null
      for (let n: Element | null = el; n && n !== document.body; n = n.parentElement) {
        const r = n.getBoundingClientRect()
        if (!found) {
          if (n instanceof HTMLImageElement || !inPixels(r)) continue
          found = n
          box = r
        } else if ([r.left - box!.left, r.top - box!.top, r.width - box!.width, r.height - box!.height].every(d => Math.abs(d) < 2)) found = n
        // The outermost of those that cover the same: the fewer steps lead there, the surer another copy has it.
        if (found.id && !GENERATED.test(found.id)) break
      }
      return found ?? el
    }
    /** Where an action is to happen here. Where a map is put together differently, its drawing still is the map. */
    const locate = (o: PageOp): Element | null => {
      if (!o.at) return null
      const there = find(o.at)
      // The way there may lead to something else by now, and that is no map if it covers nothing.
      if (!o.px || (o.kind !== 'wheel' && o.kind !== 'drag') || (there && inPixels(there.getBoundingClientRect()))) return there
      let widest: Element | null = null
      let most = 0
      for (const c of document.querySelectorAll('canvas')) {
        const r = c.getBoundingClientRect()
        if (inPixels(r) && r.width * r.height > most) { widest = c; most = r.width * r.height }
      }
      return widest ?? there
    }
    const onWheel = (e: WheelEvent): void => {
      if (replaying || !e.isTrusted) return
      scrollsNow(400)
      // Watching only: the page scrolls, and nothing in it turns.
      if (!may.act) return e.stopImmediatePropagation()
      const el = targetOf(e)
      const now = performance.now()
      if (el) realSetTimeout(() => {
        if (!e.defaultPrevented || scrolledAt >= now) return
        const mods = (e.ctrlKey ? 1 : 0) | (e.metaKey ? 2 : 0) | (e.shiftKey ? 4 : 0) | (e.altKey ? 8 : 0)
        if (turning && (now - turning.last > TURN_PAUSE_MS || turning.mods !== mods || turning.path.length >= 1800 || Math.hypot(e.clientX - turning.spot[0], e.clientY - turning.spot[1]) > 12)) endTurn()
        if (!turning) {
          finish()
          const surface = surfaceOf(el)
          const { box, px } = placeOf(surface)
          const [x, y] = spotIn(e, box, px)
          turning = { id: newId(), at: anchorOf(surface), px, x, y, mods, path: [], told: 0, began: now, last: now, spot: [e.clientX, e.clientY], timer: 0, end: 0 }
        }
        const t = turning
        const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? innerHeight : 1
        t.path.push(Math.round(e.deltaX * unit * 100) / 100, Math.round(e.deltaY * unit * 100) / 100, Math.round(now - t.last))
        t.last = now
        t.timer ||= realSetTimeout(tellTurn, t.told ? 40 : SCROLLS_MS, t) as unknown as number
        realClearTimeout(t.end)
        t.end = realSetTimeout(endTurn, TURN_PAUSE_MS) as unknown as number
      }, 0)
    }

    // ---- Where this person points and looks. No action: nothing on the page changes, and no log hears of it ----
    const OFTEN_MS = 50
    const part = (v: number): number => Math.round(v * 10_000) / 10_000
    let pointed: Element | null = null
    let pointedAt: Anchor | null = null
    let pointer: { x: number; y: number } | null = null
    let pointing = 0
    const tellPointer = (down = false, ping = false): void => {
      realClearTimeout(pointing)
      pointing = 0
      if (!pointer || !pointed?.isConnected) return
      const { box: r } = placeOf(pointed)
      if (!r.width || !r.height) return
      const p: Pointer = { at: pointedAt ??= anchorOf(pointed, true), x: part((pointer.x - r.left) / r.width), y: part((pointer.y - r.top) / r.height), ...(pointed instanceof HTMLCanvasElement ? { w: Math.round(r.width), h: Math.round(r.height) } : {}) }
      post({ t: 'here', p, ...(down ? { down } : {}), ...(ping ? { ping } : {}) })
    }
    const onPoint = (e: PointerEvent): void => {
      if (!isTop || replaying || !e.isTrusted) return
      const el = targetOf(e)
      if (el !== pointed) { pointed = el; pointedAt = null }
      pointer = { x: e.clientX, y: e.clientY }
      if (e.type === 'pointerdown') return tellPointer(true, !may.act || spotlightMode || e.altKey)
      pointing ||= realSetTimeout(tellPointer, OFTEN_MS) as unknown as number
    }
    const onPointAway = (e: PointerEvent): void => {
      if (!isTop || !e.isTrusted || e.relatedTarget) return
      realClearTimeout(pointing)
      pointing = 0
      pointer = null
      post({ t: 'here', p: null })
    }

    /** The others' pointers, drawn by the view outside: the site cannot see or fake them. */
    const others = new Map<string, Pointer & { el: Element | null }>()
    let plotting = 0
    const plot = (): void => {
      plotting = 0
      const spots: Array<{ who: string; x: number; y: number; off?: 'top' | 'bottom' | 'left' | 'right' }> = []
      const vw = Math.max(1, innerWidth)
      const vh = Math.max(1, innerHeight)
      for (const [who, p] of others) {
        try { if (!p.el?.isConnected) p.el = find(p.at) } catch { p.el = null }
        const r = p.el && placeOf(p.el).box
        if (!r?.width || !r.height) continue
        const middle = p.w && p.h && p.el instanceof HTMLCanvasElement
        const rawX = middle ? r.left + r.width / 2 + (p.x - 0.5) * p.w! : r.left + p.x * r.width
        const rawY = middle ? r.top + r.height / 2 + (p.y - 0.5) * p.h! : r.top + p.y * r.height
        const off = rawY < -8 ? 'top' : rawY > vh + 8 ? 'bottom' : rawX < -8 ? 'left' : rawX > vw + 8 ? 'right' : undefined
        const x = off ? Math.min(vw - 24, Math.max(12, rawX)) : rawX
        const y = off ? Math.min(vh - 28, Math.max(12, rawY)) : rawY
        spots.push({ who, x, y, ...(off ? { off } : {}) })
      }
      post({ t: 'spots', spots })
    }
    const plotSoon = (): void => { if (others.size) plotting ||= realSetTimeout(plot, 16) as unknown as number }

    /** Until then, scrolling is this person's own doing. */
    let ownUntil = 0
    const scrollsNow = (ms: number): void => { ownUntil = Math.max(ownUntil, performance.now() + ms) }
    /** Until then, it is from following someone, and not told on. */
    let ledUntil = 0
    let scroller: Element | null = null
    let viewing = 0
    const windowOf = (el: Element | null): { top: number; left: number; width: number; height: number } => el ? el.getBoundingClientRect() : { top: 0, left: 0, width: innerWidth, height: innerHeight }
    const viewOf = (el: Element | null): View => {
      const box = el ?? document.scrollingElement ?? document.documentElement
      const w = windowOf(el)
      const of = (now: number, all: number, shown: number): number => part(all > shown ? now / (all - shown) : 0)
      const view: View = { scroller: el && anchorOf(el, true), ref: null, in: 0, down: 0, top: of(box.scrollTop, box.scrollHeight, box.clientHeight), left: of(box.scrollLeft, box.scrollWidth, box.clientWidth) }
      for (const down of [0.35, 0.5, 0.65, 0.2]) {
        const ref = document.elementFromPoint(w.left + w.width / 2, w.top + w.height * down)
        if (!ref || ref === el || ref === document.body || ref === document.documentElement || (el && !el.contains(ref))) continue
        // What does not move along says nothing about where one is.
        let stays = false
        for (let n: Element | null = ref; n && n !== el && !stays; n = n.parentElement) stays = /fixed|sticky/.test(getComputedStyle(n).position)
        const r = ref.getBoundingClientRect()
        if (stays || !r.height) continue
        return { ...view, ref: anchorOf(ref, true), in: part((w.top + w.height * down - r.top) / r.height), down }
      }
      return view
    }
    const tellView = (): void => {
      viewing = 0
      if (scroller && !scroller.isConnected) scroller = null
      post({ t: 'here', v: viewOf(scroller) })
    }
    const onScroll = (e: Event): void => {
      const now = scrolledAt = performance.now()
      plotSoon()
      if (now < ownUntil) {
        // Rolling on after the hand let go
        ownUntil = Math.max(ownUntil, now + 150)
        ledUntil = 0
        post({ t: 'strayed' })
      } else if (now < ledUntil) return
      scroller = e.target instanceof Element && e.target !== document.documentElement ? e.target : null
      viewing ||= realSetTimeout(tellView, OFTEN_MS) as unknown as number
    }
    /** To where someone else is. */
    const lookAt = (v: View): void => {
      if (performance.now() < ownUntil) return
      const el = v.scroller ? find(v.scroller) : null
      if (v.scroller && !el) return
      const box = el ?? document.scrollingElement ?? document.documentElement
      const w = windowOf(el)
      const ref = v.top > 0 && v.ref ? find(v.ref) : null
      const r = ref?.getBoundingClientRect()
      const top = r?.height ? box.scrollTop + r.top + v.in * r.height - (w.top + v.down * w.height) : v.top * (box.scrollHeight - box.clientHeight)
      const left = v.left * (box.scrollWidth - box.clientWidth)
      if (Math.abs(top - box.scrollTop) < 2 && Math.abs(left - box.scrollLeft) < 2) return
      ledUntil = performance.now() + 200
      box.scrollTo({ top, left, behavior: 'instant' })
    }
    const onOwnScroll = (e: Event): void => {
      if (replaying || !e.isTrusted) return
      if (e instanceof KeyboardEvent) return void (/^(?:Arrow|Page|Home|End| )/.test(e.key) && !editable(targetOf(e)) && scrollsNow(400))
      // A finger on the page, or the mouse on its scroll bar
      if (e.type === 'touchmove') return scrollsNow(1000)
      if (e instanceof MouseEvent && e.target === document.documentElement && e.clientX >= document.documentElement.clientWidth) scrollsNow(5000)
    }

    const isBox = (el: Element | null): el is HTMLInputElement => el instanceof HTMLInputElement && (el.type === 'checkbox' || el.type === 'radio')
    const onChange = (event: Event): void => {
      if (replaying || !event.isTrusted) return
      const el = targetOf(event)
      if (!el || secret(el)) return
      const opId = newId()
      if (isBox(el)) say('op', { opId, kind: 'check', at: anchorOf(el), on: el.checked })
      else if (el instanceof HTMLSelectElement) say('op', { opId, kind: 'select', at: anchorOf(el), text: JSON.stringify([...el.selectedOptions].map(o => o.value)) })
      else if (el instanceof HTMLInputElement && /^(?:range|color)$/.test(el.type)) say('op', { opId, kind: 'select', at: anchorOf(el), text: JSON.stringify([el.value]) })
      else return
      causes(opId)
    }
    const ACTS = 'a,button,input,select,textarea,summary,label,[role],[onclick],[tabindex],[contenteditable]'
    let clickHandlers = 0
    /** Handlers set as a property (`el.onclick = …`), which nobody hears of. */
    const handled = (el: Element, ...names: Array<'onclick' | 'onmousedown' | 'onmouseup' | 'onpointerdown' | 'onpointerup' | 'onkeydown' | 'onkeyup' | 'onkeypress'>): Element | null => {
      for (let at: Element | null = el; at; at = at.parentElement ?? (at.getRootNode() as ShadowRoot).host ?? null) if (names.some(n => (at as HTMLElement)[n])) return at
      return names.some(n => document[n] || window[n]) ? document.documentElement : null
    }
    const modsOf = (e: MouseEvent | KeyboardEvent): number => (e.ctrlKey ? 1 : 0) | (e.metaKey ? 2 : 0) | (e.shiftKey ? 4 : 0) | (e.altKey ? 8 : 0)
    const onClick = (event: Event): void => {
      if (replaying || !event.isTrusted) return
      const e = event as MouseEvent
      if (justDragged) return
      finish()
      const el = targetOf(e)
      if (!el) return
      // Boxes and lists report their new state instead; the click on a label is repeated by the browser on its field.
      const field = el.closest('label')?.control ?? el
      if (isBox(field) || field instanceof HTMLSelectElement || el instanceof HTMLOptionElement) return
      if (field instanceof HTMLInputElement && field.type === 'file') {
        if (!may.secrets) {
          e.preventDefault()
          post({ t: 'file-refused' })
        } else {
          // Let guests know the hoster's OS file picker is open.
          post({ t: 'file-picking', on: true })
          const done = (): void => {
            field.removeEventListener('change', done)
            field.removeEventListener('cancel', done)
            window.removeEventListener('focus', onFocus)
            post({ t: 'file-picking', on: false })
          }
          const onFocus = (): void => { realSetTimeout(done, 300) }
          field.addEventListener('change', done, { once: true })
          field.addEventListener('cancel', done, { once: true })
          window.addEventListener('focus', onFocus, { once: true })
        }
        return
      }
      if (start.mirror) {
        if (!may.act) return
        e.preventDefault()
        post({ t: 'mirror-input', input: { kind: e.detail === 2 ? 'dblclick' : 'click', x: Math.round(e.clientX), y: Math.round(e.clientY), mods: modsOf(e) } })
        return
      }
      const acts = el.closest(ACTS)
      const opId = newId()
      causes(opId)
      const target = acts && !(acts instanceof HTMLLabelElement) && !(el instanceof HTMLCanvasElement) ? acts : isMap(el) && inPixels(el.getBoundingClientRect()) ? surfaceOf(el) : el
      const at = anchorOf(target)
      const { box, px } = placeOf(target)
      const [x, y] = spotIn(e, box, px)
      const mods = modsOf(e)
      const clicks = e.detail === 2 ? 2 : undefined
      // From the keyboard a click has no place.
      const tell = (): void => say('op', { opId, kind: 'click', at, ...(e.detail ? { x, y, ...(px ? { px } : {}) } : {}), ...(mods ? { mods } : {}), ...(clicks ? { clicks } : {}) })
      if (acts || clickHandlers || handled(el, 'onclick', 'onmousedown', 'onmouseup', 'onpointerdown', 'onpointerup')) return tell()
      // A click on bare text matters only if something came of it.
      const seen = changes
      realSetTimeout(() => { if (changes !== seen) tell() }, 60)
    }
    const onContextMenu = (event: Event): void => {
      if (replaying || !event.isTrusted || !may.act) return
      const e = event as MouseEvent
      if (start.mirror) {
        e.preventDefault()
        post({ t: 'mirror-input', input: { kind: 'contextmenu', x: Math.round(e.clientX), y: Math.round(e.clientY), mods: modsOf(e) } })
        return
      }
      const el = targetOf(e)
      if (!el) return
      finish()
      const opId = newId()
      causes(opId)
      const target = isMap(el) && inPixels(el.getBoundingClientRect()) ? surfaceOf(el) : el
      const at = anchorOf(target)
      const { box, px } = placeOf(target)
      const [x, y] = spotIn(e, box, px)
      const mods = modsOf(e)
      say('op', { opId, kind: 'click', at, button: 2, x, y, ...(px ? { px } : {}), ...(mods ? { mods } : {}) })
    }
    // ---- HTML5 Drag-and-Drop (photo albums, kanban cards, itinerary sorting) ----
    let dndSource: { at: Anchor; text: string } | null = null
    const onDragStart = (event: Event): void => {
      if (replaying || !event.isTrusted || !may.act) return
      const e = event as DragEvent
      const el = targetOf(e)
      if (!el) return
      const text = e.dataTransfer?.getData('text/plain') || ''
      dndSource = { at: anchorOf(el), text }
    }
    const onDrop = (event: Event): void => {
      const src = dndSource
      dndSource = null
      if (!src || replaying || !event.isTrusted || !may.act) return
      const e = event as DragEvent
      const el = targetOf(e)
      if (!el) return
      const opId = newId()
      causes(opId)
      const text = src.text || e.dataTransfer?.getData('text/plain') || ''
      say('op', { opId, kind: 'dnd', at: src.at, to: anchorOf(el), ...(text ? { text: text.slice(0, 500) } : {}) })
    }
    // ---- Synced video & audio playback + local page mute ----
    let pageMuted = false
    const wasMuted = new WeakMap<HTMLMediaElement, boolean>()
    const syncMute = (el: HTMLMediaElement): void => {
      if (pageMuted) {
        if (!wasMuted.has(el)) wasMuted.set(el, el.muted)
        el.muted = true
      } else if (wasMuted.has(el)) {
        el.muted = wasMuted.get(el)!
        wasMuted.delete(el)
      }
    }
    const setMuted = (on: boolean): void => {
      pageMuted = on
      for (const el of document.querySelectorAll<HTMLMediaElement>('video,audio')) syncMute(el)
    }
    // ---- Shared Text Highlighting (opt-in: normal selection stays private) ----
    const onSelectUp = (event: Event): void => {
      if (!isTop || replaying || !event.isTrusted) return
      realSetTimeout(() => {
        const sel = getSelection()
        const text = sel && !sel.isCollapsed ? sel.toString().replace(/\s+/g, ' ').trim() : ''
        if (text.length < 3) return post({ t: 'selected', quote: '' })
        const node = sel!.anchorNode
        const el = node instanceof Element ? node : node?.parentElement
        if (!el || secret(el)) return post({ t: 'selected', quote: '' })
        post({ t: 'selected', quote: text.slice(0, 160), at: anchorOf(el) })
      }, 20)
    }
    const flashHighlight = (at: Anchor | null, color: string): void => {
      const el = at ? find(at) : null
      if (!(el instanceof HTMLElement)) return
      el.scrollIntoView({ behavior: 'smooth', block: 'center' })
      const prevOutline = el.style.outline
      const prevBg = el.style.backgroundColor
      el.style.outline = `3px solid ${color}`
      el.style.backgroundColor = `color-mix(in srgb, ${color} 18%, transparent)`
      realSetTimeout(() => {
        el.style.outline = prevOutline
        el.style.backgroundColor = prevBg
      }, 7_000)
    }
    const onMirrorKey = (event: Event): void => {
      if (!start.mirror || !may.act || replaying || !event.isTrusted) return
      const e = event as KeyboardEvent
      if (/^(?:Shift|Control|Alt|Meta)$/.test(e.key)) return
      e.preventDefault()
      if (e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) {
        post({ t: 'mirror-input', input: { kind: 'type', text: e.key } })
      } else {
        post({ t: 'mirror-input', input: { kind: 'key', key: e.key } })
      }
    }
    const onMirrorWheel = (event: Event): void => {
      if (!start.mirror || !may.act || replaying || !event.isTrusted) return
      const e = event as WheelEvent
      post({ t: 'mirror-input', input: { kind: 'wheel', x: Math.round(e.clientX), y: Math.round(e.clientY), dx: Math.round(e.deltaX), dy: Math.round(e.deltaY) } })
    }
    const lastMediaOp = new WeakMap<HTMLMediaElement, number>()
    const onMedia = (action: 'play' | 'pause' | 'seek') => (event: Event): void => {
      const el = event.target
      if (!(el instanceof HTMLMediaElement)) return
      if (pageMuted) syncMute(el)
      if (replaying || !may.act) return
      // Only sync user-initiated playback changes, not page autoplay on load.
      if (performance.now() - actedAt > 2500) return
      const now = performance.now()
      if (action === 'seek' && now - (lastMediaOp.get(el) ?? 0) < 250) return
      lastMediaOp.set(el, now)
      const opId = newId()
      causes(opId)
      say('op', { opId, kind: 'media', at: anchorOf(el), media: { action, time: Math.round(el.currentTime * 100) / 100, ...(el.playbackRate !== 1 ? { rate: el.playbackRate } : {}) } })
    }
    let keyHandlers = 0
    const onKey = (event: Event): void => {
      const e = event as KeyboardEvent
      if (replaying || !e.isTrusted || e.isComposing || /^(?:Shift|Control|Alt|Meta|CapsLock|Dead|Process|Unidentified)$/.test(e.key)) return
      const el = targetOf(e) ?? document.body
      if (secret(el) || el instanceof HTMLSelectElement) return
      const inField = editable(el)
      const mods = (e.ctrlKey ? 1 : 0) | (e.metaKey ? 2 : 0) | (e.shiftKey ? 4 : 0) | (e.altKey ? 8 : 0)
      const strong = e.key === 'Enter' || e.key === 'Escape'
      if (!strong && !keyHandlers && !handled(el, 'onkeydown', 'onkeyup', 'onkeypress')) return
      if (strong || (inField && (mods & 11 || e.key.length > 1))) finish()
      const opId = newId()
      const at = el === document.body || el === document.documentElement ? null : anchorOf(el)
      const tell = (): void => say('op', { opId, kind: 'key', at, key: e.key, ...(mods ? { mods } : {}) })
      if (strong || !inField) {
        causes(opId)
        tell()
      } else if (e.key.length > 1 || mods & 11) {
        // Moving the caret is private; a list of suggestions reacting to it is not.
        causes(opId)
        realSetTimeout(() => { if (e.defaultPrevented) tell() }, 0)
      }
    }

    // ---- What someone else did ----
    const setValue = (el: HTMLElement, value: string): void => {
      const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype
      apply(Object.getOwnPropertyDescriptor(proto, 'value')!.set!, el, [value])
    }
    const splice = (el: HTMLElement, pos: number, cut: number, text: string): void => {
      const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT)
      const spot = (offset: number): [Node, number] => {
        walker.currentNode = el
        let last: Node | null = null
        for (let n = walker.nextNode(); n; n = walker.nextNode()) {
          const size = n.nodeValue!.length
          if (offset <= size) return [n, offset]
          offset -= size
          last = n
        }
        return last ? [last, last.nodeValue!.length] : [el, 0]
      }
      const range = document.createRange()
      range.setStart(...spot(pos))
      range.setEnd(...spot(pos + cut))
      range.deleteContents()
      if (!text) return
      const { startContainer: node, startOffset: offset } = range
      if (node instanceof Text) node.insertData(offset, text)
      else range.insertNode(document.createTextNode(text))
    }
    const writeText = (el: HTMLElement, next: string, data: string): void => {
      const current = textOf(el)
      let a = 0
      while (a < next.length && a < current.length && next[a] === current[a]) a++
      let z = 0
      while (z < next.length - a && z < current.length - a && next[next.length - 1 - z] === current[current.length - 1 - z]) z++
      if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
        // The caret stays between the letters it was between.
        const { selectionStart: from, selectionEnd: to } = el
        const kept = (at: number): number => (at <= a ? at : Math.max(a, at + next.length - current.length))
        setValue(el, next)
        if (from !== null && to !== null && document.activeElement === el) el.setSelectionRange(kept(from), kept(to))
      } else splice(el, a, current.length - a - z, next.slice(a, next.length - z))
      el.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true, inputType: 'insertText', data }))
    }

    // Several people may type in one field at once. Each change is kept with its place in the log, and
    // the field's text is all of them applied in that order: the same everywhere, once the log has them.
    interface Change { pos: number; cut: number; text: string; seq: number; /** Still being typed. */ draft: boolean; at: number; /** Empty: this person. */ author?: string }
    interface Field { start: string; /** What the changes gave last. */ result: string; /** What the page made of it. */ last: string; changes: Map<string, Change>; moved: boolean }
    const fields = new WeakMap<HTMLElement, Field>()
    const fieldOf = new Map<string, HTMLElement>()
    /** Not in the log yet: after everything that is, in the order it came. */
    let arrival = 1e12
    const DRAFT_LASTS_MS = 10_000
    const ordered = (f: Field): Change[] => [...f.changes.values()].filter(c => !c.draft || performance.now() - c.at < DRAFT_LASTS_MS).sort((a, b) => a.seq - b.seq)
    const applied = (start: string, all: Change[]): string => all.reduce((t, c) => t.slice(0, c.pos) + c.text + t.slice(c.pos + c.cut), start)
    const fieldAt = (el: HTMLElement, now: string): Field => {
      let f = fields.get(el)
      // The page itself changed the text meanwhile: that is the new beginning.
      if (!f || f.last !== now) fields.set(el, f = { start: now, result: now, last: now, changes: new Map(), moved: false })
      return f
    }
    /** What of `now` is in the log, or this person's own. */
    const agreedIn = (el: HTMLElement, now: string): string => {
      const f = fields.get(el)
      if (!f || f.last !== now || f.result !== now) return now
      const all = ordered(f)
      return all.some(c => c.draft) ? applied(f.start, all.filter(c => !c.draft)) : now
    }
    const keepChange = (el: HTMLElement, f: Field, id: string, c: Change): void => {
      f.changes.set(id, c)
      fieldOf.set(id, el)
      if (fieldOf.size > 1000) fieldOf.delete(fieldOf.keys().next().value!)
      if (f.changes.size <= 200) return
      const old = [...f.changes].sort(([, a], [, b]) => a.seq - b.seq).slice(0, 100)
      if (old.at(-1)![1].seq >= 1e12) return
      f.start = applied(f.start, old.map(([, o]) => o))
      for (const [o] of old) f.changes.delete(o)
    }
    const settle = (el: HTMLElement, data = ''): void => {
      const f = fields.get(el)
      if (!f) return
      if (edit?.el === el) return void (f.moved = true)
      if (textOf(el) !== f.last) return void fields.delete(el)
      const next = applied(f.start, ordered(f))
      if (next === f.result) return
      const was = replaying
      replaying = true
      try { writeText(el, next, data) } finally { replaying = was }
      f.result = next
      f.last = textOf(el)
      before.set(el, f.last)
    }
    /** This person's own stretch of typing: already in the field. */
    function typed(e: Edit, c: { pos: number; cut: number; text: string }): void {
      const now = textOf(e.el)
      const f = fieldAt(e.el, e.base)
      keepChange(e.el, f, e.id, { ...c, seq: arrival++, draft: false, at: performance.now(), author: '' })
      f.last = f.result = now
      // A page that rewrites what is typed: go on from what it made.
      if (!f.moved && applied(f.start, ordered(f)) !== now) return void fields.delete(e.el)
      f.moved = false
      settle(e.el)
    }
    /** Someone else's, letter by letter and then for good. */
    function retype(el: HTMLElement, o: PageOp, final: boolean): void {
      let f = fieldAt(el, textOf(el))
      const { opId, pos = 0, cut = 0, text = '', base } = o
      // Copies differ. Unless someone typed here at the same time, the field is what its author saw.
      const others = [...f.changes].filter(([id, c]) => id !== opId && (c.draft || (c.author !== o.author && c.seq > (o.seen ?? 0))))
      if (base !== undefined && !others.length && applied(f.start, ordered(f).filter(c => c !== f.changes.get(opId))) !== base) {
        const now = textOf(el)
        fields.set(el, f = { start: base, result: now, last: now, changes: new Map(), moved: false })
      }
      const known = f.changes.get(opId)
      if (known && !known.draft && !final) return
      keepChange(el, f, opId, { pos, cut, text, seq: o.seq || (known?.seq ?? arrival++), draft: !final, at: performance.now(), author: o.author })
      settle(el, text)
      if (final) el.dispatchEvent(new Event('change', { bubbles: true }))
    }
    /** The log says where a change belongs. */
    const placed = (opId: string, seq: number): void => {
      latest = Math.max(latest, seq)
      const el = fieldOf.get(opId)
      const c = el && fields.get(el)?.changes.get(opId)
      if (!c) return
      c.seq = seq
      settle(el)
    }
    /** Never takes the keyboard from this person: not from another field, and not from another part of the app. */
    let focused: HTMLElement | null = null
    const focus = (el: HTMLElement | null): void => {
      if (edit || el === focused) return
      if (document.hasFocus()) el?.focus({ preventScroll: true })
      else {
        const tell = (target: HTMLElement, type: string): void => { target.dispatchEvent(new FocusEvent(type, { bubbles: type.length > 5, composed: true })) }
        if (focused) for (const type of ['blur', 'focusout']) tell(focused, type)
        if (el) for (const type of ['focus', 'focusin']) tell(el, type)
      }
      focused = el
    }
    const pointAt = (r: DOMRect, px: Px | undefined, x: number, y: number): { clientX: number; clientY: number } =>
      px === 'middle' ? { clientX: r.left + r.width / 2 + x, clientY: r.top + r.height / 2 + y } : px ? { clientX: r.left + x, clientY: r.top + y } : { clientX: r.left + r.width * x, clientY: r.top + r.height * y }
    // Pointers that exist only here cannot be captured, and need not be: all their events go to one element.
    for (const name of ['setPointerCapture', 'releasePointerCapture'] as const) {
      const real = Element.prototype[name]
      Element.prototype[name] = function (id: number) { if (id !== GHOST) apply(real, this, [id]) }
    }
    const GHOST = 7001
    /** Drags under way elsewhere, and how much of each happened here already. */
    const dragged = new Map<string, { el: Element; done: number; px?: Px }>()
    function follow(o: PageOp, final: boolean, from = 0): void {
      let d = dragged.get(o.opId)
      if (!d) {
        const el = locate(o)
        if (!el || from) return
        dragged.set(o.opId, d = { el, done: 0, px: o.px })
      }
      const { el } = d
      const { box: r } = placeOf(el)
      const path = o.path ?? []
      const send = (type: string, i: number, buttons: number): void => {
        const init = { bubbles: true, cancelable: true, composed: true, view: window, detail: type === 'move' ? 0 : 1, button: type === 'move' ? -1 : 0, buttons, ...pointAt(r, d.px, path[i], path[i + 1]) }
        el.dispatchEvent(new PointerEvent(`pointer${type}`, { ...init, pointerId: GHOST, pointerType: 'mouse', isPrimary: true, pressure: buttons ? 0.5 : 0 }))
        el.dispatchEvent(new MouseEvent(`mouse${type}`, { ...init, button: 0 }))
      }
      for (let i = Math.max(0, d.done - from); i + 1 < path.length; i += 2) {
        if (from + i === 0) { send('move', i, 0); send('down', i, 1) } else send('move', i, 1)
      }
      d.done = Math.max(d.done, from + path.length)
      if (!final) return
      dragged.delete(o.opId)
      send('up', path.length - 2, 0)
    }
    /** Turns of the wheel elsewhere: how much of each came here, and what of it is still to happen. */
    interface Turned { el: Element; got: number; todo: number[]; at: number; running: Promise<void> | null }
    const turned = new Map<string, Turned>()
    /** One turn of the wheel, on whatever is at that place in this copy. */
    const turn = (o: PageOp, el: Element, across: number, down: number): void => {
      const m = o.mods ?? 0
      const spot = pointAt(placeOf(el).box, o.px, o.x ?? 0.5, o.y ?? 0.5)
      const there = document.elementFromPoint(spot.clientX, spot.clientY)
      const was = replaying
      replaying = true
      // What a map loads or reports then is each copy's own.
      try {
        within(null, false, () => (there && el.contains(there) ? there : el).dispatchEvent(new WheelEvent('wheel', {
          bubbles: true, cancelable: true, composed: true, view: window, deltaX: across, deltaY: down, ...spot, ctrlKey: Boolean(m & 1), metaKey: Boolean(m & 2), shiftKey: Boolean(m & 4), altKey: Boolean(m & 8),
        })))
      } finally { replaying = was }
    }
    async function spin(o: PageOp, el: Element | null, final: boolean, from = 0): Promise<void> {
      let t = turned.get(o.opId)
      if (!t) {
        if (!el || from) return
        turned.set(o.opId, t = { el, got: 0, todo: [], at: -Infinity, running: null })
        if (turned.size > 50) turned.delete(turned.keys().next().value!)
      }
      const path = o.path ?? []
      t.todo.push(...path.slice(Math.max(0, t.got - from)))
      t.got = Math.max(t.got, from + path.length)
      // Maps make another zoom of the same turns when they come all at once, so they keep the pace they had.
      t.running ??= unwind(o, t).finally(() => { t.running = null })
      if (!final) return
      await t.running
      turned.delete(o.opId)
    }
    async function unwind(o: PageOp, t: Turned): Promise<void> {
      while (t.todo.length >= 3) {
        const [across, down, ms] = t.todo.splice(0, 3)
        const early = t.at + Math.min(Number(ms) || 0, 120) - performance.now()
        if (early > 3) await new Promise(r => realSetTimeout(r, early))
        t.at = performance.now()
        turn(o, t.el, Number(across) || 0, Number(down) || 0)
      }
    }
    function repeat(o: PageOp, el: Element): void {
      if (o.kind === 'drag') return follow(o, true)
      const target = el as HTMLElement
      const { box: r } = placeOf(target)
      const m = o.mods ?? 0
      const modFlags = { ctrlKey: Boolean(m & 1), metaKey: Boolean(m & 2), shiftKey: Boolean(m & 4), altKey: Boolean(m & 8) }
      const btn = o.button ?? 0
      const mouse = { bubbles: true, cancelable: true, composed: true, view: window, detail: o.clicks ?? 1, button: btn, ...modFlags, ...pointAt(r, o.px, o.x ?? 0.5, o.y ?? 0.5) }
      if (o.kind === 'click') {
        const pointer = { ...mouse, pointerId: 1, pointerType: 'mouse', isPrimary: true }
        for (const type of ['pointerover', 'mouseover', 'pointermove', 'mousemove']) target.dispatchEvent(new (type.startsWith('p') ? PointerEvent : MouseEvent)(type, pointer))
        const buttons = btn === 2 ? 2 : 1
        target.dispatchEvent(new PointerEvent('pointerdown', { ...pointer, buttons }))
        target.dispatchEvent(new MouseEvent('mousedown', { ...mouse, buttons }))
        focus(target.closest<HTMLElement>('a[href],button,input,textarea,select,[tabindex],[contenteditable]'))
        target.dispatchEvent(new PointerEvent('pointerup', pointer))
        target.dispatchEvent(new MouseEvent('mouseup', mouse))
        if (btn === 2) {
          target.dispatchEvent(new MouseEvent('contextmenu', mouse))
        } else {
          target.dispatchEvent(new PointerEvent('click', pointer))
          if (o.clicks === 2) target.dispatchEvent(new MouseEvent('dblclick', mouse))
        }
      } else if (o.kind === 'dnd') {
        const dest = o.to ? find(o.to) : null
        if (!dest) return
        let dt: DataTransfer | undefined
        try {
          dt = new DataTransfer()
          if (o.text) dt.setData('text/plain', o.text)
        } catch { /* fallback without DataTransfer */ }
        const init: DragEventInit = { bubbles: true, cancelable: true, composed: true, ...(dt ? { dataTransfer: dt } : {}) }
        target.dispatchEvent(new DragEvent('dragstart', init))
        dest.dispatchEvent(new DragEvent('dragenter', init))
        dest.dispatchEvent(new DragEvent('dragover', init))
        dest.dispatchEvent(new DragEvent('drop', init))
        target.dispatchEvent(new DragEvent('dragend', init))
      } else if (o.kind === 'media' && el instanceof HTMLMediaElement && o.media) {
        if (o.media.rate && el.playbackRate !== o.media.rate) el.playbackRate = o.media.rate
        if (Math.abs(el.currentTime - o.media.time) > 0.4) try { el.currentTime = o.media.time } catch { /* not seekable yet */ }
        if (pageMuted) syncMute(el)
        if (o.media.action === 'play') {
          void el.play().catch(() => {
            if (!el.muted) {
              el.muted = true
              void el.play().catch(() => {})
              post({ t: 'notice', message: 'Video started muted — unmute it if you want sound.' })
            }
          })
        } else if (o.media.action === 'pause') el.pause()
      } else if (o.kind === 'check') {
        if ((el as HTMLInputElement).checked !== o.on) target.click()
      } else if (o.kind === 'select') {
        const values = JSON.parse(o.text ?? '[]') as string[]
        if (el instanceof HTMLSelectElement) for (const option of el.options) option.selected = values.includes(option.value)
        else setValue(target, values[0])
        for (const type of ['input', 'change']) target.dispatchEvent(new Event(type, { bubbles: true, composed: true }))
      } else if (o.kind === 'key') {
        const m = o.mods ?? 0
        const init = { key: o.key, code: o.key!.length > 1 ? o.key : /[a-z]/i.test(o.key!) ? `Key${o.key!.toUpperCase()}` : '', bubbles: true, cancelable: true, composed: true, ctrlKey: Boolean(m & 1), metaKey: Boolean(m & 2), shiftKey: Boolean(m & 4), altKey: Boolean(m & 8) }
        const legacy = ({ Enter: 13, Escape: 27, ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40, ' ': 32, Backspace: 8, Tab: 9, Delete: 46 } as Record<string, number>)[o.key!] ?? o.key!.toUpperCase().charCodeAt(0)
        const make = (type: string): KeyboardEvent => {
          const e = new KeyboardEvent(type, init)
          for (const k of ['keyCode', 'which']) Object.defineProperty(e, k, { value: legacy })
          return e
        }
        const go = target.dispatchEvent(make('keydown'))
        // With a submit button, the browser pressed it and that click is an action of its own.
        if (go && o.key === 'Enter' && el instanceof HTMLInputElement && el.form && !el.form.querySelector('[type=submit],button:not([type])')) el.form.requestSubmit()
        target.dispatchEvent(make('keyup'))
      }
    }
    // Some pages never come to rest: a request that stays open, a clock that ticks. What was waited for
    // in vain once is not waited for again, or a copy would take that long for every action it repeats.
    const endless = new Set<number>()
    let restless = false
    /** Until nothing has happened for `still` ms: scripts attach to a page some time after it shows. */
    const quiet = async (still: number, most: number): Promise<void> => {
      const end = performance.now() + most
      const awaited = (): boolean => { for (const id of pending.keys()) if (!endless.has(id)) return true; return false }
      let moved = 0
      for (let since = performance.now(), seen = changes; performance.now() < end; ) {
        await new Promise(r => realSetTimeout(r, 25))
        const moves = !restless && changes !== seen
        if (moves) moved = performance.now()
        if (moves || awaited()) { seen = changes; since = performance.now() }
        if (performance.now() - since >= still) return
      }
      for (const id of pending.keys()) endless.add(id)
      if (performance.now() - moved < still) restless = true
    }
    let settled: Promise<void> | null = null
    let line: Promise<unknown> = Promise.resolve()
    /** One thing after the other. Where one fails, the next still comes. */
    const queue = (step: () => unknown): void => { line = line.then(step).catch(() => {}) }
    /** While repeating the past, how long to wait in all for things that are not on the page. */
    let hoping = 8000
    /**
     * Pop-ups come when they like, often after everything else. What was clicked in one before this copy
     * opened, mostly to close it, is done as soon as it shows, unless someone here has just called it up.
     */
    const expected: PageOp[] = []
    const expect = (o: PageOp): void => {
      if (expected.push(o) > 1) return
      const until = performance.now() + 45_000
      const check = (): void => {
        for (const op of [...expected]) {
          const el = locate(op)
          const layer = el && layerOf(el, /^fixed$/)
          if (!layer || !el.getClientRects().length) continue
          expected.splice(expected.indexOf(op), 1)
          if (performance.now() - actedAt > 1500) queue(() => redoPast(op, el))
        }
        if (expected.length && performance.now() < until) realSetTimeout(check, 100)
        else expected.length = 0
      }
      check()
    }
    const redo = (o: PageOp, el: Element): void => {
      replaying = true
      try {
        within(o.opId, false, () => (o.kind === 'text' ? retype(el as HTMLElement, o, true) : repeat(o, el)))
      } catch { /* the page's own error */ } finally { replaying = false }
    }
    /** A button often shows before the site made it work. If a click in a pop-up came to nothing, it is tried again. */
    const tries = new Map<string, number>()
    const redoPast = (o: PageOp, el: Element): void => {
      const layer = o.kind === 'click' ? layerOf(el, /^fixed$/) : null
      const before = layer?.outerHTML
      redo(o, el)
      if (!layer) return
      realSetTimeout(() => {
        const n = (tries.get(o.opId) ?? 0) + 1
        tries.set(o.opId, n)
        // Startup scripts may have put the same pop-up back, with a new node and the handler.
        const now = locate(o)
        const box = now && layerOf(now, /^fixed$/)
        if (n < 20 && now && box && now.getClientRects().length && box.outerHTML === before) expect(o)
      }, 500)
    }
    // ---- Cookie boxes, answered with only what is necessary ----
    const labelOf = (el: Element): string => (el instanceof HTMLInputElement ? el.value : el.textContent?.trim() || el.getAttribute('aria-label') || '')
    const wordsOf = (el: Element): string => (el as HTMLElement).innerText || el.textContent || ''
    /** The box a button belongs to, if it is one that asks about cookies. */
    const cookieBoxOf = (el: Element): Element | null => {
      const layer = layerOf(el, /^(?:fixed|sticky)$/)
      if (layer && aboutCookies(wordsOf(layer))) return layer
      for (let n: Element | null = el; n && !contentRoot(n); n = above(n)) {
        if (/cookie|consent|gdpr/i.test(`${n.id} ${n.getAttribute('class') ?? ''}`) && aboutCookies(wordsOf(n))) return n
      }
      // Some sites ask on a page of its own.
      return /consent/i.test(`${here.href} ${el.closest('form')?.getAttribute('action') ?? ''}`) && aboutCookies(wordsOf(document.body)) ? document.body : null
    }
    const answered = new WeakMap<Element, number>()
    let seeking = false
    const seekBoxes = async (): Promise<void> => {
      if (seeking) return
      seeking = true
      // Boxes come within seconds, or not at all.
      const until = performance.now() + 60_000
      await (settled ??= quiet(300, 6000))
      for (; may.refuse && performance.now() < until; await new Promise(r => realSetTimeout(r, 700))) {
        // What was done before is repeated first, and nobody is interrupted.
        if (catchingUp || edit || performance.now() - actedAt < 1000 || !document.body) continue
        try {
          const roots: ParentNode[] = [document, ...[...shadows].filter(s => s.mode === 'open' && s.host.isConnected)]
          const el = roots.flatMap(r => [...r.querySelectorAll('button,[role="button"],a,input[type="submit"],input[type="button"]')])
            .find(b => refuses(labelOf(b)) && !b.hasAttribute('aria-expanded') && (answered.get(b) ?? 0) < 3 && b.getClientRects().length && getComputedStyle(b).visibility === 'visible' && cookieBoxOf(b))
          if (!el) continue
          answered.set(el, (answered.get(el) ?? 0) + 1)
          const o: PageOp = { opId: newId(), pageId: page.id, kind: 'click', at: anchorOf(el), x: 0.5, y: 0.5 }
          say('op', o)
          post({ t: 'refused', label: labelOf(el).replace(/\s+/g, ' ').trim() })
          replaying = true
          try { within(o.opId, true, () => repeat(o, el)) } finally { replaying = false }
        } catch { /* a page that is just going away */ }
      }
      seeking = false
    }

    /** What someone who comes now would find lying over the page. */
    const covers = (): Cover[] => {
      const hits = new Map<Element, { all: number; middle: number; center: number }>()
      /** Something to look at that a layer hides here. A column that is pinned beside the page hides nothing. */
      const hidesSome = (layer: Element, x: number, y: number): boolean => document.elementsFromPoint(x, y).some(n => !layer.contains(n) && !n.contains(layer)
        && (n.matches('img,picture,canvas,video,svg,button,input,a') || [...n.childNodes].some(c => c.nodeType === Node.TEXT_NODE && c.nodeValue!.trim())))
      const STEPS = 12
      for (let i = 0; i < STEPS * STEPS; i++) {
        const [x, y] = [(i % STEPS + 0.5) / STEPS, (Math.floor(i / STEPS) + 0.5) / STEPS]
        let el = document.elementFromPoint(x * innerWidth, y * innerHeight)
        for (let inner = el?.shadowRoot?.elementFromPoint(x * innerWidth, y * innerHeight); inner && inner !== el; inner = el!.shadowRoot?.elementFromPoint(x * innerWidth, y * innerHeight)) el = inner
        const layer = el && layerOf(el, /^fixed$/)
        if (!layer) continue
        const hit = hits.get(layer) ?? { all: 0, middle: 0, center: 0 }
        hit.all++
        if (Math.abs(x - 0.5) < 0.3 && Math.abs(y - 0.5) < 0.3 && hidesSome(layer, x * innerWidth, y * innerHeight)) hit.middle++
        if (Math.abs(x - 0.5) < 1 / STEPS && Math.abs(y - 0.5) < 1 / STEPS) hit.center++
        hits.set(layer, hit)
      }
      const all = STEPS * STEPS
      const found: Cover[] = []
      const whole = Math.max(1, wordsOf(document.body).length)
      for (const [el, { all: n, middle, center }] of hits) {
        const text = wordsOf(el).replace(/\s+/g, ' ').trim()
        const cookies = aboutCookies(text) && text.length < 3000
        const dialog = el.matches('[role="dialog"],[role="alertdialog"],dialog,[aria-modal="true"]')
        // Some sites put their whole page into something fixed.
        const isPage = !dialog && (el.querySelector('main,article,[role="main"]') !== null || text.length > 0.7 * whole)
        if (cookies ? n >= 2 : dialog ? n >= all * 0.05 : !isPage && (middle >= all * 0.05 || center === 4)) found.push({ text: text.slice(0, 80), cookies })
      }
      // The shade behind a pop-up says nothing of its own.
      const named = found.filter(c => c.text)
      return (named.length ? named : found).filter((c, i, list) => list.findIndex(o => o.text === c.text) === i).slice(0, 4)
    }

    const perform = async (o: PageOp): Promise<void> => {
      if (!catchingUp) actedAt = performance.now()
      latest = Math.max(latest, o.seq ?? 0)
      // Told at the very moment: what this person did meanwhile came before or after it.
      const did = (): void => post({ t: 'did', opId: o.opId })
      if (o.kind === 'back') {
        did()
        return travel(Number(o.text) || -1)
      }
      await (settled ??= quiet(300, 6000))
      if (catchingUp) {
        // Scripts hook into the settled DOM and their timers put handlers back.
        await settlingDone
        await quiet(75, 3000)
      }
      const asked = performance.now()
      const patience = asked + (catchingUp ? Math.max(hoping, 300) : 4000)
      let el = o.at ? locate(o) : document.body
      // The page may still be drawing what the action was on.
      while (!el && performance.now() < patience) {
        await new Promise(r => realSetTimeout(r, 40))
        el = locate(o)
      }
      if (catchingUp) hoping -= performance.now() - asked
      if (!el) {
        did()
        if (!catchingUp) return post({ t: 'missed' })
        return o.kind === 'click' ? expect(o) : undefined
      }
      // Both are typing here: what this person has so far counts as said, and the log puts the two in order.
      if (edit?.el === el) finish()
      did()
      if (o.kind === 'wheel') return spin(o, el, true)
      if (catchingUp || o.kind === 'click') redoPast(o, el)
      else redo(o, el)
    }

    // ---- Where this person was, for a fresh copy that takes this one's place ----
    const place = (): Place => {
      let el = document.hasFocus() ? document.activeElement : null
      while (el?.shadowRoot?.activeElement) el = el.shadowRoot.activeElement
      const field = el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement ? el : null
      const scrolls: Place['scrolls'] = []
      for (const e of document.body?.querySelectorAll('*') ?? []) if ((e.scrollTop || e.scrollLeft) && scrolls.length < 30) scrolls.push([anchorOf(e), e.scrollLeft, e.scrollTop])
      return { x: scrollX, y: scrollY, scrolls, focus: el && el !== document.body ? anchorOf(el) : null, selection: field && field.selectionStart !== null ? [field.selectionStart, field.selectionEnd!] : null }
    }
    const restore = ({ x, y, scrolls, focus: at, selection }: Place): void => {
      window.scrollTo({ left: x, top: y, behavior: 'instant' })
      for (const [a, left, top] of scrolls) find(a)?.scrollTo({ left, top, behavior: 'instant' })
      const el = at && (find(at) as HTMLElement | null)
      if (!el) return
      el.focus({ preventScroll: true })
      focused = el
      if (selection && (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement)) try { el.setSelectionRange(...selection) } catch { /* not a field with a caret */ }
    }

    port.onmessage = ({ data }: MessageEvent<Message>) => {
      if (data.t === 'reply') {
        pending.get(data.id)?.(data)
        pending.delete(data.id)
      } else if (data.t === 'may') {
        may = data as never
        if (may.refuse) seekBoxes()
      }
      else if (data.t === 'op') queue(() => perform(data.op))
      else if (data.t === 'seq') queue(() => placed(data.opId, data.seq))
      else if (data.t === 'place') post({ t: 'place', place: place() })
      else if (data.t === 'restore') restore(data.place)
      else if (data.t === 'finish') {
        finish()
        post({ t: 'finished' })
      }
      else if (data.t === 'ping') post({ t: 'pong' })
      else if (data.t === 'point') {
        if (data.p) others.set(data.who, { ...data.p, el: null })
        else others.delete(data.who)
        plotting ||= realSetTimeout(plot, 0) as unknown as number
      } else if (data.t === 'view') try { lookAt(data.v) } catch { /* not a place this page has */ }
      else if (data.t === 'where') tellView()
      else if (data.t === 'hides') setHides(data.selectors as Array<string | { selector: string; mode?: 'hide' | 'blur' }>)
      else if (data.t === 'lenses') setLenses(data.lenses as SharedLens[])
      else if (data.t === 'guard-reply') resolveGuardReply(String(data.id ?? ''), Boolean(data.allowed))
      else if (data.t === 'pick') pick(Boolean(data.on), data.mode === 'blur' ? 'blur' : data.mode === 'clip' ? 'clip' : 'hide')
      else if (data.t === 'highlight') flashHighlight((data.at as Anchor) ?? null, String(data.color || '#0f5c6e'))
      else if (data.t === 'mirror-patch' && start.mirror) {
        keep(data.blobs ?? [])
        const patches = Array.isArray(data.patches) ? data.patches as Array<{ selector: string; text?: string; attrs?: Record<string, string | null> }> : null
        let appliedIncremental = false
        if (data.incremental && patches?.length) {
          appliedIncremental = true
          for (const p of patches) {
            let target: Element | null = null
            try { target = document.querySelector(p.selector) } catch { appliedIncremental = false; break }
            if (!target) { appliedIncremental = false; break }
            if (p.text !== undefined) target.textContent = p.text
            if (p.attrs) {
              for (const [ak, av] of Object.entries(p.attrs)) {
                if (av === null) target.removeAttribute(ak)
                else target.setAttribute(ak, av)
              }
            }
          }
        }
        if (!appliedIncremental) {
          const needs = (data.needs ?? []) as Array<{ url: string; hash: string | null }>
          const nextHtml = String(data.html ?? '').replace(/cbres:(\d+):/g, (_, i) => local.get(needs[Number(i)]?.hash ?? '') ?? 'data:,')
          const doc = new DOMParser().parseFromString(nextHtml, 'text/html')
          if (doc.body && document.body) {
            const sx = scrollX
            const sy = scrollY
            morphElement(document.body as unknown as MorphElement, doc.body as unknown as MorphElement)
            window.scrollTo({ left: sx, top: sy, behavior: 'instant' })
          }
        }
        if (Array.isArray(data.canvasFrames) && data.canvasFrames.length) {
          applyCanvasFrames(document as unknown as MorphRoot, data.canvasFrames as CanvasFrame[])
        }
        applyHides()
        applyLenses()
        plotSoon()
      }
      else if (data.t === 'spotlight') spotlightMode = Boolean(data.on)
      else if (data.t === 'mute') setMuted(Boolean(data.on))
      else if (data.t === 'unlock-scroll') {
        document.documentElement.style.setProperty('overflow', 'auto', 'important')
        if (document.body) {
          document.body.style.setProperty('overflow', 'auto', 'important')
          if (document.body.style.height === '100vh') document.body.style.removeProperty('height')
        }
        look()
      }
      else if (data.t === 'covers') post({ t: 'covers', covers: covers() })
      else if (data.t === 'nudge') queue(() => {
        const el = locate(data.op)
        if (el) turn(data.op, el, 0, Number(data.down))
      })
      else if (data.t === 'sum') post({ t: 'sum', sum: sumUp() })
      else if (data.t === 'draft' && data.op.kind === 'wheel') void spin(data.op, locate(data.op), false, data.op.from)
      else if (data.t === 'draft' && data.op.kind === 'drag') {
        replaying = true
        try { within(data.op.opId, false, () => follow(data.op, false, data.op.from)) } finally { replaying = false }
      } else if (data.t === 'draft') {
        const el = find(data.op.at)
        if (!el || edit?.el === el) return
        replaying = true
        try { within(data.op.opId, false, () => retype(el as HTMLElement, data.op, false)) } finally { replaying = false }
      } else if (data.t === 'sync') queue(async () => {
        await quiet(75, 1500)
        if (data.live) {
          await settlingDone
          catchingUp = false
        }
        post({ t: 'synced', id: data.id })
      })
      else if (data.t === 'part') {
        const stream = streams.get(data.stream)
        try {
          if (data.end) stream?.close()
          else stream?.enqueue(new Uint8Array(data.body))
        } catch { /* the page stopped reading */ }
        if (data.end) streams.delete(data.stream)
      } else if (data.t.startsWith('ws-')) sockets.get(data.key)?.take(data)
    }

    // ---- The document itself ----
    keep(start.blobs)
    for (const n of head.needs) {
      if (!n.hash) continue
      const blob = local.get(n.hash)
      if (blob) ready.set(n.url, blob)
    }
    const html = start.html.replace(/cbres:(\d+):/g, (_, i) => local.get(head.needs[Number(i)]?.hash ?? '') ?? 'data:,')
    const importMap = /<script type="importmap">([^<]*)<\/script>/.exec(html)?.[1]
    if (importMap) try { for (const url of Object.keys((JSON.parse(importMap) as { imports?: Record<string, string> }).imports ?? {})) mapped.add(url) } catch { /* a broken map maps nothing */ }
    document.open()
    // Opening a document drops every listener, so these come now, ahead of any the page adds.
    const on = (target: EventTarget, type: string, fn: (e: any) => void, capture = true): void => apply(realAdd, target, [type, fn, capture])
    on(document, 'securitypolicyviolation', onRefused)
    on(document, 'wheel', keepScroll)
    on(document, 'touchmove', keepScroll)
    const wallLock = new MutationObserver(() => unlockWall())
    for (const type of ['pointermove', 'pointerdown']) on(window, type, onPoint)
    on(window, 'pointerout', onPointAway)
    on(window, 'scroll', onScroll)
    on(window, 'resize', plotSoon)
    for (const type of ['keydown', 'touchmove', 'mousedown']) on(window, type, onOwnScroll)
    on(window, 'wheel', onWheel)
    for (const type of ['pointermove', 'pointerdown', 'pointerup', 'mousedown', 'mouseup', 'click', 'dblclick', 'auxclick', 'contextmenu', 'keydown', 'keypress', 'keyup', 'beforeinput', 'paste', 'drop', 'dragstart', 'touchstart']) on(window, type, onAny)
    on(window, 'error', onLoadError)
    on(window, 'click', onClick)
    on(window, 'contextmenu', onContextMenu)
    on(window, 'mouseup', onSelectUp)
    if (start.mirror) {
      on(window, 'keydown', onMirrorKey)
      on(window, 'wheel', onMirrorWheel)
    }
    on(window, 'dragstart', onDragStart)
    on(window, 'drop', onDrop)
    on(window, 'play', onMedia('play'))
    on(window, 'pause', onMedia('pause'))
    on(window, 'seeked', onMedia('seek'))
    on(window, 'beforeinput', onBeforeInput)
    on(window, 'pointerdown', onDown)
    on(window, 'pointermove', onMove)
    on(window, 'pointerup', onUp)
    on(window, 'pointercancel', () => { drag = null })
    on(window, 'input', onInput)
    on(window, 'change', onChange)
    on(window, 'keydown', onKey)
    on(window, 'focusout', finish)
    on(window, 'message', (e: MessageEvent) => { if (e.data === 'cb-port') e.stopImmediatePropagation() })
    EventTarget.prototype.addEventListener = function (this: EventTarget, type: string, fn: any, options?: any) {
      if (type === 'keydown' || type === 'keyup' || type === 'keypress') keyHandlers++
      else if (/^(?:pointer|mouse)move$/.test(type)) moveHandlers++
      else if ((type === 'click' || type === 'pointerdown' || type === 'mousedown') && this instanceof Element && this !== document.body) clickHandlers++
      return apply(realAdd, this ?? window, [type, fn, options])
    }
    // The browser must never follow a link or send a form itself: that would leave the sandbox. So its
    // own action is always off, and ours comes once the page had its say, wherever it stops the event.
    const instead = (event: Event, action: () => void): void => {
      let prevented = event.defaultPrevented
      event.preventDefault()
      Object.defineProperties(event, {
        defaultPrevented: { configurable: true, get: () => prevented },
        returnValue: { configurable: true, get: () => !prevented, set: (v: boolean) => { prevented ||= !v } },
        preventDefault: { configurable: true, value: () => { prevented = true } },
      })
      const cause = op
      const own = mine
      realSetTimeout(() => { if (!prevented) within(cause, own, action) }, 0)
    }
    const follows = (link: Element): (() => void) | null => {
      const href = (apply(realGet, link, ['href']) ?? apply(realGet, link, ['xlink:href'])) as string | null
      const blank = (apply(realGet, link, ['target']) as string | null)?.toLowerCase() === '_blank'
      return href === null ? null : link.hasAttribute('download') ? () => {} : () => go(href, blank)
    }
    on(window, 'click', (e: MouseEvent) => {
      const link = e.composedPath().find((n): n is Element => n instanceof HTMLAnchorElement || n instanceof HTMLAreaElement || n instanceof SVGAElement)
      const action = link && follows(link)
      if (action) instead(e, action)
    })
    // Links that are not in the page: their events pass no window.
    const realClick = HTMLElement.prototype.click
    HTMLElement.prototype.click = function () {
      if (this.isConnected || !(this instanceof HTMLAnchorElement)) return apply(realClick, this, [])
      follows(this)?.()
    }
    const realDispatch = EventTarget.prototype.dispatchEvent
    EventTarget.prototype.dispatchEvent = function (event: Event) {
      if (event.type === 'click' && this instanceof HTMLAnchorElement && !this.isConnected) { follows(this)?.(); return true }
      return apply(realDispatch, this ?? window, [event])
    }
    const submit = async (form: HTMLFormElement, by: HTMLElement | null): Promise<void> => {
      const attr = (name: string): string => (by && apply(realGet, by, [`form${name}`]) as string | null) || (apply(realGet, form, [name]) as string | null) || ''
      const url = new URL(attr('action') ? absolute(attr('action')) : here.href)
      const data = by instanceof HTMLButtonElement || by instanceof HTMLInputElement ? new FormData(form, by) : new FormData(form)
      const plain = new URLSearchParams([...data].map(([k, v]) => [k, typeof v === 'string' ? v : v.name]))
      if (attr('method').toLowerCase() !== 'post') {
        url.search = plain.toString()
        return open(url.href)
      }
      const cause = op
      const own = mine
      const encoded = new Response(attr('enctype') === 'multipart/form-data' ? data : plain)
      const type = encoded.headers.get('content-type')!
      const body = await encoded.arrayBuffer()
      within(cause, own, () => open(url.href, { method: 'POST', type, body }))
    }
    on(window, 'submit', (e: SubmitEvent) => {
      const form = e.target as HTMLFormElement
      const by = e.submitter
      if ((by?.getAttribute('formmethod') ?? form.getAttribute('method') ?? '').toLowerCase() !== 'dialog') instead(e, () => void submit(form, by))
    })
    HTMLFormElement.prototype.submit = function () { void submit(this, null) }

    watch.observe(document, { childList: true, subtree: true })
    let loaded = false
    let hooked = Boolean(start.still)
    const done = (): void => {
      if (loaded || !hooked) return
      loaded = true
      if (here.hash) scrollToHash()
      moved()
      post({ t: 'loaded' })
    }
    on(window, 'load', () => realSetTimeout(done, 0), false)
    realSetTimeout(() => { endSettling(); hooked = true; done() }, 10_000)
    writing = true
    if (start.still) document.write(`<meta http-equiv="Content-Security-Policy" content="script-src 'none'">`)
    document.write(html.includes('data-cb-core') ? html : `<style data-cb-core>${CRUFT_CSS}</style>${html}`)
    document.close()
    writing = false
    if (settling) rememberIds(document)
    const restoreCanvas = (): void => {
      for (const canvas of document.querySelectorAll('canvas[data-cb-canvas]')) {
        const data = canvas.getAttribute('data-cb-canvas')
        canvas.removeAttribute('data-cb-canvas')
        if (!data || !(canvas instanceof HTMLCanvasElement)) continue
        const picture = new Image()
        picture.onload = () => { try { canvas.getContext('2d')?.drawImage(picture, 0, 0) } catch { /* the page owns this canvas */ } }
        picture.src = data
      }
    }
    const hookScripts = async (): Promise<void> => {
      const held = [...document.querySelectorAll('script[type="application/cb-script"], script[type="application/cb-module"]')] as HTMLScriptElement[]
      for (const old of held) {
        await new Promise<void>(resolve => {
          const next = document.createElement('script')
          for (const { name, value } of [...old.attributes]) if (name !== 'type') apply(realSet, next, [name, value])
          if (old.type === 'application/cb-module') next.type = 'module'
          else next.async = false
          const src = apply(realGet, old, ['src']) as string | null
          if (!src) next.text = old.text
          next.onload = next.onerror = () => resolve()
          old.replaceWith(next)
          if (!src) resolve()
        })
      }
    }
    restoreCanvas()
    hideCruft(document)
    applyHides()
    unlockWall()
    for (const img of document.images) if (pictured(img)) showImage(img)
    void (start.still ? Promise.resolve() : hookScripts()).then(async () => {
      if (settling) {
        document.dispatchEvent(new Event('DOMContentLoaded', { bubbles: true }))
        window.dispatchEvent(new Event('load'))
      }
      hooked = true
      hideCruft(document)
      applyHides()
      unlockWall()
      for (const img of document.images) if (pictured(img) && !(img.complete && img.naturalWidth)) showImage(img)
      done()
      if (settling) {
        // Startup timers may briefly touch the settled DOM; finish as soon as it quiets down.
        await quiet(250, 2000)
        endSettling()
      }
    })
    wallLock.observe(document.documentElement, { attributes: true, attributeFilter: ['style', 'class'] })
    if (document.body) wallLock.observe(document.body, { attributes: true, attributeFilter: ['style', 'class'] })
    realSetTimeout(look, 400)
    realSetTimeout(look, 1600)
    realSetTimeout(look, 3200)
    // The page moves under the pointers when something loads.
    setInterval(plotSoon, 400)
    let title = ''
    setInterval(() => { if (document.title !== title) { title = document.title; moved() } }, 1000)
  }

  const secure = crypto.getRandomValues.bind(crypto)
  const trueRandom = (b: Uint8Array): void => { secure(b as Uint8Array<ArrayBuffer>) }
})()
