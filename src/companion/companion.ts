// SPDX-License-Identifier: MIT
// The program behind a shared page. It opens documents and passes on the requests of every copy of
// them. What the site sent the hoster's copy is kept, for those who come later and repeat what
// happened. It talks only to the hoster's tab.
import { randomBytes, randomInt } from 'node:crypto'
import { EventEmitter } from 'node:events'
import type { ApprovalDecision, Hide, NavState, PageHead } from '../types.js'
import { encodeFrame, type Frame, type Head } from '../shared/wire.js'
import { Kept, isSelector } from './kept.js'
import { RewriteService } from '../rewriter/rewrite-service.js'
import { nearest, questionOf, sameButWindow, sameImageVariant, type Asked } from '../shared/requests.js'
import type { Ask, MirrorInput, MirrorSession, MirrorSnapshot, SiteSocket } from './browser.js'
import type { SharedTabPayload } from './bridge.js'
import { Fetcher, type FetcherOptions, type SiteResponse } from './fetcher.js'
import { Filters, type Heard } from './filters.js'
import { pack, packFile, Site, type AssetKind, type Blob_, type Open } from './site.js'

const MAX_RECORDED_BYTES = 256 * 1024 * 1024
/** Copies that ask for the same thing within this time of each other share the answer. */
const TOGETHER_MS = 3_000
/** How long another copy's request waits for the one of the person who acted. */
const AUTHOR_MS = 60_000
/** The same, for what the page submits by itself. */
const SPEAKER_MS = 10_000
const TWIN_MS = 10_000
const MAX_SENT = 20_000
/** Answers from here on are files: each tab gets one once, however often its copies ask. */
const MIN_FILE_BYTES = 2_000
/** What a member's tab keeps of files, next to those the open page came with. */
const MAX_HELD_BYTES = 128 * 1024 * 1024
/** After so many files in a row that a tab could not load from a server by itself, it is not told to any more. */
const MAX_MISSES = 3
/** Where it did get some, others may just differ each time, like a few of Google's map tiles. */
const MAX_MISSES_WORKS = 12
const MAX_SOCKETS = 256
const MAX_SOCKET_LOG = 5_000
const MAX_SHARED_TABS = 8
const MAX_HISTORY = 50

interface TabEntry {
  id: string
  url: string
  title: string
  history: string[]
  historyIndex: number
  page: OpenPage | null
}

interface Answer { response: Promise<SiteResponse>; atMs: number; /** What was submitted, as far as it tells submissions apart. */ sent: string; asked: Asked; /** Copies that have it. */ given: Set<string>; packed?: Blob_; /** Server-sent events so far. */ live?: Live }
interface Live { parts: Uint8Array[]; done: boolean; more: Set<() => void> }
interface Record_ {
  loose: string
  /** What the hoster's copy got, in order; for submissions, what everyone got. */
  answers: Answer[]
  recent: Answer | null
  /** Waiting for whoever submits. */
  wanted: Set<(a: Answer) => void>
}
interface User { peer: string; copy: number; key: string; /** "Just me": listens, and never speaks for others. */ alone: boolean }
interface Socket {
  ws: SiteSocket
  /** Which frame of the page, and the address. */
  slot: string
  /** Several copies listen to this one connection. */
  shared: boolean
  /** Only the hoster's copy speaks. */
  strict: boolean
  log: Array<{ head: Head; body?: Uint8Array }>
  users: Map<string, User>
  sent: number
  sentOps: Set<string>
}
interface Member {
  /** Peer's Chronolog device key (empty string for hoster). */
  device: string
  /** Files its tab has, with what they take, the longest unused first. */
  has: Map<string, number>
  bytes: number
  /** It loads these from the site or a sibling peer, or asks for them after all. */
  offered: Map<string, Blob_>
  /** What its tab gets by itself, by server and kind of file: some let others read their pictures but not their scripts. */
  luck: Map<string, Luck>
}
const sourceOf = ({ type, open }: Blob_): string => `${new URL(open!.url).origin} ${type.split(';')[0]}`
/** `works`: whether a server lets others read what it does not mark, once a file has shown it. */
interface Luck { misses: number; works?: boolean }
interface OpenPage {
  /** What the hoster's own copy asked for, and who waits to be let along. */
  asked: Map<string, Asked>
  waiting: Set<() => void>
  /** Origins of the documents on the page. */
  origins: Set<string>
  head: PageHead; html: Blob_; blobs: Blob_[]; records: Map<string, Record_>; sockets: Set<Socket>; bytes: number
  /** Connections of these carry actions. */
  acted: Set<string>
  /** When something was last submitted: older answers no longer count as current. */
  changedAt: number
  over: boolean
  /** In place of a page that the site did not let anyone see. */
  turnedAway: boolean
  /** Embedded documents opened just now. */
  frames: Map<string, { atMs: number; made: ReturnType<Site['document']> }>
  /** Taken off here. What has a name of its own stays off on the whole site. */
  hides: Hide[]
}

export interface CompanionOptions extends FetcherOptions {
  url: string
  /** Pretty-print shared scripts with SourceMedic. Off is the fast rewrite-only path. */
  readable?: boolean
  /** File that keeps what was taken off each site, and how cookie boxes are answered, for the next time. */
  keepIn?: string
  filters?: Filters
}

const str = (v: unknown, max = 8192): string => (typeof v === 'string' ? v.slice(0, max) : '')

/** The first is what counts when a page names none. */
const oneOf = <T extends string>(v: unknown, all: [T, ...T[]]): T => all.find(a => a === v) ?? all[0]

/** Emits `frame` (bytes for the hoster's tab). */
export class Companion extends EventEmitter {
  readonly fetcher: Fetcher
  private readonly rewriter: RewriteService
  private readonly site: Site
  private page: OpenPage | null = null
  private opening = 0
  /** Only the hoster has the page: to answer cookie boxes, close pop-ups and sign in before anyone looks. */
  private preparing = true
  /** The next page to open is for everyone. */
  private showing = false
  private readonly kept: Kept
  /** Shared tabs open in this session. */
  private tabs: TabEntry[] = []
  private activeTabId: string | null = null
  /** Live Host DOM Mirror session (when Mirror Mode is active). */
  private mirrorSession: MirrorSession | null = null
  private mirrorActive = false
  private mirrorPageId: string | null = null
  private extHostSessionId: string | null = null
  private lastMirror: { head: PageHead; html: Blob_; blobs: Blob_[]; title: string; viewport?: { w: number; h: number }; canvasFrames?: MirrorSnapshot['canvasFrames'] } | null = null
  /** The pages of members who browse by themselves for now. */
  private readonly alone = new Map<string, OpenPage>()
  private readonly aloneHistory = new Map<string, { list: string[]; index: number }>()
  private readonly members = new Map<string, Member>()
  readonly filters: Filters

  constructor(private readonly options: CompanionOptions) {
    super()
    this.kept = new Kept(options.keepIn ?? null)
    this.filters = options.filters ?? new Filters()
    this.fetcher = new Fetcher({ ...options, filters: this.filters })
    this.rewriter = new RewriteService(4, Boolean(options.readable))
    this.site = new Site(this.fetcher, this.rewriter, Boolean(options.readable), this.filters)
    this.site.setCompressImages(this.kept.compressImages)
    options.browser.useBlock((url, from, kind) => this.filters.blocked(url, from, kind))
    options.browser.useHide(url => this.filters.css(url))
    void this.filters.ready
    options.browser.on('check', this.tellCheck)
    this.fetcher.on('ask', approval => this.send('', { t: 'ask', approval }))
    this.fetcher.on('answered', id => this.send('', { t: 'answered', id }))
    this.fetcher.on('trusted', origins => this.send('', { t: 'trusted', origins }))
  }

  private readonly tellCheck = (url: string): void => {
    this.send('', { t: 'notice', message: `${new URL(url).host} wants to check who is visiting. Answer it in the window that the companion opened, then reload the page here.` })
  }

  /** `peer` is '' for the hoster's own tab. */
  private send(peer: string, head: Head, body?: Uint8Array): void {
    this.emit('frame', encodeFrame({ ...head, peer }, body))
  }

  /** `asked`: what they answer. Its address is not worth repeating; those of map tiles take 5 kB. */
  private give(peer: string, blobs: Iterable<Blob_>, asked?: { id: unknown; url: string }): void {
    const member = this.members.get(peer)
    if (!member) return
    const now = new Set<string>()
    for (const blob of blobs) {
      const { hash, type, size, open } = blob
      now.add(hash)
      const had = member.has.get(hash)
      member.has.delete(hash)
      const direct = Boolean(peer && open && this.kept.loadDirectly && this.mayTry(member, blob))
      const takes = direct ? size : blob.bytes.length
      member.has.set(hash, had ?? takes)
      if (had !== undefined) continue
      member.bytes += takes
      if (direct) {
        member.offered.set(hash, blob)
        this.send(peer, { t: 'offer', hash, type, ...(open!.url === asked?.url ? { of: asked.id } : { url: open!.url }), size: open!.size, changed: Boolean(open!.changes) }, open!.changes)
      } else {
        const peerHolder = peer && blob.bytes.length >= 16_384 ? this.findPeerHolder(peer, hash) : null
        if (peerHolder) {
          member.offered.set(hash, blob)
          this.send(peer, { t: 'peer-blob', hash, type, gz: blob.gz, from: peerHolder })
        } else {
          this.sendBlob(peer, blob)
        }
      }
    }
    if (member.bytes > MAX_HELD_BYTES) this.drop(peer, member, now)
  }

  /** Finds a sibling guest that already holds `hash` so peers can swarm blobs instead of uploading N times from the hoster. */
  private findPeerHolder(forPeer: string, hash: string): string | null {
    for (const [otherPeer, other] of this.members) {
      if (!otherPeer || otherPeer === forPeer || !other.device) continue
      if (other.has.has(hash) && !other.offered.has(hash)) return other.device
    }
    return null
  }

  private mayTry(member: Member, blob: Blob_): boolean {
    const { sure } = blob.open!
    let luck = member.luck.get(sourceOf(blob))
    if (!luck) member.luck.set(sourceOf(blob), luck = { misses: 0 })
    return luck.misses < (luck.works ? MAX_MISSES_WORKS : MAX_MISSES) && (sure || luck.works !== false)
  }

  private sendBlob(peer: string, { hash, type, gz, bytes }: Blob_): void { this.send(peer, { t: 'blob', hash, type, gz }, bytes) }

  /** Frees the tab of what it did not use for longest. It hears so before anything that counts on it. */
  private drop(peer: string, member: Member, now: Set<string>): void {
    // A fresh copy of a page starts from the files that came with it.
    const keep = new Set([...now, ...member.offered.keys(), ...[this.page, this.alone.get(peer)].flatMap(p => p?.blobs.map(b => b.hash) ?? [])])
    const hashes: string[] = []
    for (const [hash, bytes] of member.has) {
      if (member.bytes <= MAX_HELD_BYTES) break
      if (keep.has(hash)) continue
      member.has.delete(hash)
      member.bytes -= bytes
      hashes.push(hash)
    }
    if (hashes.length) this.send(peer, { t: 'drop', hashes })
  }

  /** What became of a file the tab was to load by itself or from a peer. `read`: it got one there, if perhaps not the same. */
  private loaded(peer: string, hash: string, ok: boolean, read: boolean): void {
    const member = this.members.get(peer)
    const blob = member?.offered.get(hash)
    if (!member || !blob) return
    member.offered.delete(hash)
    if (blob.open) {
      const luck = member.luck.get(sourceOf(blob))
      if (luck) {
        if (read) luck.works = true
        else if (!blob.open.sure) luck.works ??= false
        luck.misses = ok ? 0 : luck.misses + 1
      }
    }
    if (!ok) this.sendBlob(peer, blob)
  }

  private activeTab(): TabEntry | null {
    return this.tabs.find(t => t.id === this.activeTabId) ?? this.tabs[0] ?? null
  }

  private navState(): NavState {
    const active = this.activeTab()
    return {
      tabs: this.tabs.map(t => ({ id: t.id, url: t.url, title: t.title, active: t.id === active?.id })),
      canBack: Boolean(active && active.historyIndex > 0),
      canForward: Boolean(active && active.historyIndex >= 0 && active.historyIndex < active.history.length - 1),
    }
  }

  private tellNav(peer?: string): void {
    const nav = this.navState()
    if (peer !== undefined) return this.send(peer, { t: 'nav', nav })
    for (const p of this.members.keys()) if (!p || !this.preparing) this.send(p, { t: 'nav', nav })
  }

  private show(peer: string): void {
    if (peer && this.preparing) return this.send(peer, { t: 'preparing' })
    if (this.mirrorActive && this.lastMirror) {
      const { head, html, blobs, title, viewport } = this.lastMirror
      this.give(peer, blobs)
      this.send(peer, { t: 'mirror-state', on: true })
      this.send(peer, { t: 'mirror-frame', page: head, gz: html.gz, title, viewport }, html.bytes)
      this.tellHides(peer)
      this.tellNav(peer)
      return
    }
    if (!this.page) return
    const { head, html, blobs } = this.page
    this.give(peer, blobs)
    this.send(peer, { t: 'page', page: head, gz: html.gz, preparing: this.preparing }, html.bytes)
    this.tellHides(peer)
    this.tellNav(peer)
  }

  /** Toggles live Host DOM Mirror mode (ideal for anti-bot sites & personalized social feeds). */
  private async setMirror(on: boolean, url?: string): Promise<void> {
    if (!on) {
      const session = this.mirrorSession
      this.mirrorSession = null
      this.mirrorActive = false
      this.mirrorPageId = null
      this.lastMirror = null
      await session?.close()
      this.broadcast({ t: 'mirror-state', on: false })
      for (const peer of this.members.keys()) this.show(peer)
      return
    }
    const target = url || this.page?.head.url || this.options.url
    this.options.guard.checkUrl(target)
    await this.mirrorSession?.close()
    this.mirrorActive = true
    this.mirrorPageId = randomBytes(9).toString('base64url')
    this.broadcast({ t: 'mirror-state', on: true })
    const world = this.fetcher.worldForNavigation(target)
    this.mirrorSession = await this.options.browser.openMirror(world, target, snap => {
      void this.pushMirror(snap)
    })
  }

  private async pushMirror(snap: MirrorSnapshot): Promise<void> {
    if (!this.mirrorActive) return
    const built = await this.site.staticDocument(snap.url, snap.html)
    const id = this.mirrorPageId ??= randomBytes(9).toString('base64url')
    const head: PageHead = { ...built.head, id, by: this.fetcher.hoster, seed: 1, now: Date.now() }
    const html = pack(built.html, 'text/html')
    const isPatch = Boolean(this.lastMirror && this.lastMirror.head.url === snap.url)
    this.lastMirror = { head, html, blobs: built.blobs, title: snap.title, viewport: snap.viewport, canvasFrames: snap.canvasFrames }
    // Ensure a virtual OpenPage exists so asset/image fetches from the mirrored frame resolve cleanly.
    const tab = this.activeTab()
    if (!this.page || this.page.head.id !== id) {
      const virtual: OpenPage = {
        asked: new Map(), waiting: new Set(), origins: new Set([new URL(snap.url).origin]), head, html, blobs: built.blobs,
        records: new Map(), sockets: new Set(), bytes: 0, acted: new Set(), changedAt: 0, over: false, turnedAway: false, frames: new Map(), hides: [],
      }
      this.page = virtual
      if (tab) { tab.page = virtual; tab.url = snap.url; tab.title = snap.title || tab.title }
    } else {
      this.page.origins.add(new URL(snap.url).origin)
      this.page.head = head
      if (tab) { tab.url = snap.url; tab.title = snap.title || tab.title }
    }
    for (const peer of this.members.keys()) {
      if (peer && this.preparing) continue
      this.give(peer, built.blobs)
      this.send(peer, {
        t: isPatch ? 'mirror-patch' : 'mirror-frame',
        page: head,
        gz: html.gz,
        title: snap.title,
        viewport: snap.viewport,
        ...(snap.canvasFrames?.length ? { canvasFrames: snap.canvasFrames } : {}),
      }, html.bytes)
    }
  }

  /** Receives a tab or live DOM snapshot sent from the browser extension (Playwright-free hosting). */
  async shareFromExtension(payload: SharedTabPayload): Promise<void> {
    this.options.guard.checkUrl(payload.url)
    if (payload.mirror && payload.html) {
      await this.mirrorSession?.close()
      this.mirrorSession = null
      this.extHostSessionId = payload.sessionId ?? this.extHostSessionId
      this.mirrorActive = true
      if (!this.mirrorPageId) this.mirrorPageId = randomBytes(9).toString('base64url')
      this.broadcast({ t: 'mirror-state', on: true })
      await this.pushMirror({
        url: payload.url,
        title: payload.title || payload.url,
        html: payload.html,
        viewport: payload.viewport ?? { w: 1280, h: 800 },
        hash: randomBytes(8).toString('base64url'),
        canvasFrames: payload.canvasFrames,
      })
      this.emit('opened', payload.url)
      return
    }
    await this.open({ url: payload.url, author: this.fetcher.hoster, newTab: this.tabs.length > 0 })
  }

  /** Sharing ended. Whoever shares next, also the same person, has the page alone first. */
  stopped(): void { this.fetcher.hoster = '' }

  /** The hoster's tab connected, or connected again. */
  attach(hoster: string): void {
    if (this.fetcher.hoster !== hoster) {
      this.preparing = true
      this.showing = false
      const oldPages = [...new Set([this.page, ...this.tabs.map(t => t.page)])]
      this.page = null
      this.tabs = []
      this.activeTabId = null
      for (const old of oldPages) this.release(old)
    }
    this.fetcher.hoster = hoster
    this.members.clear()
    this.leaveAll()
    this.tellPersonal()
    this.send('', { t: 'trusted', origins: this.fetcher.trustedOrigins })
    if (!this.page) void this.open({ url: this.options.url }).catch(() => {})
  }

  async open({ url, method = 'GET', headers = {}, body = null, op = null, author = '', from, newTab = false, historyJump = false }: {
    url: string; method?: string; headers?: Record<string, string>; body?: Uint8Array | null; op?: string | null; author?: string; from?: string; newTab?: boolean; historyJump?: boolean
  }): Promise<void> {
    const turn = ++this.opening
    if (this.preparing) this.send('', { t: 'opening', url })
    else this.broadcast({ t: 'opening', url })
    await this.filters.ready
    const made = await this.site.document({ url, method, headers, body, op, author, from: from ?? this.page?.head.url ?? url, navigation: true })
    if (turn !== this.opening) return
    const tell = (head: Head): void => { if (this.preparing) this.send('', head); else this.broadcast(head) }
    // Everyone keeps what they have rather than the site's refusal.
    if (made.turnedAway && this.page && !this.page.turnedAway) {
      this.showing = false
      return tell({ t: 'away', url })
    }
    if (this.showing) this.preparing = this.showing = false
    const next = this.fresh(made, author)
    const old = this.page
    let tab = this.activeTab()
    if (!tab || (newTab && this.tabs.length < MAX_SHARED_TABS)) {
      tab = { id: randomBytes(6).toString('base64url'), url: next.head.url, title: titleOf(made.html, next.head.url), history: [], historyIndex: -1, page: null }
      this.tabs.push(tab)
      this.activeTabId = tab.id
    }
    const prevTabPage = tab.page
    tab.page = next
    tab.url = next.head.url
    tab.title = titleOf(made.html, next.head.url)
    if (!historyJump) {
      if (tab.history[tab.historyIndex] !== tab.url) {
        tab.history = [...tab.history.slice(0, tab.historyIndex + 1), tab.url].slice(-MAX_HISTORY)
        tab.historyIndex = tab.history.length - 1
      }
    }
    this.page = next
    this.release(prevTabPage)
    if (old !== prevTabPage) this.release(old)
    for (const peer of this.members.keys()) this.show(peer)
    this.emit('opened', this.page.head.url)
    if (made.turnedAway) tell({ t: 'away', url })
  }

  private switchTab(tabId: string): void {
    const tab = this.tabs.find(t => t.id === tabId)
    if (!tab || !tab.page || tab.id === this.activeTabId) return
    this.activeTabId = tab.id
    this.page = tab.page
    for (const peer of this.members.keys()) this.show(peer)
  }

  private closeTab(tabId: string): void {
    if (this.tabs.length <= 1) return
    const index = this.tabs.findIndex(t => t.id === tabId)
    if (index === -1) return
    const [removed] = this.tabs.splice(index, 1)
    const wasActive = removed.id === this.activeTabId
    if (wasActive) {
      const next = this.tabs[Math.min(index, this.tabs.length - 1)]!
      this.activeTabId = next.id
      this.page = next.page
    }
    this.release(removed.page)
    if (wasActive) {
      for (const peer of this.members.keys()) this.show(peer)
    } else this.tellNav()
  }

  private async travel(peer: string, author: string, by: number, alone: boolean): Promise<void> {
    const step = by < 0 ? -1 : 1
    if (alone) {
      const h = this.aloneHistory.get(peer)
      if (!h) return
      const nextIndex = h.index + step
      const target = h.list[nextIndex]
      if (!target) return
      h.index = nextIndex
      return this.openAlone(peer, author, target, true)
    }
    const tab = this.activeTab()
    if (!tab) return
    const nextIndex = tab.historyIndex + step
    const target = tab.history[nextIndex]
    if (!target) return
    tab.historyIndex = nextIndex
    await this.open({ url: target, author, historyJump: true })
  }

  /**
   * On: the hoster gets a page of their own at `url`, and the others wait. Off: that page is for everyone
   * from now on, or what is at `url` where they could not repeat what the hoster did.
   */
  private async prepare(on: boolean, url: string, author: string): Promise<void> {
    if (url) this.options.guard.checkUrl(url)
    if (on || !url) {
      this.preparing = on
      this.showing = false
      for (const peer of this.members.keys()) if (peer) this.show(peer)
      if (!url) return
    } else this.showing = true
    try {
      await this.open({ url, author })
    } catch (err) {
      this.showing = false
      throw err
    }
  }

  private tellHides(peer: string): void {
    if (this.page) this.send(peer, { t: 'hides', page: this.page.head.id, hides: [...this.kept.hides(new URL(this.page.head.url).origin), ...this.page.hides] })
  }

  /** Takes something off (or blurs it on) the page for everyone, or puts it back. */
  private hide(selector: string, label: string, by: string, off: boolean, mode: 'hide' | 'blur' = 'hide'): void {
    const { page } = this
    if (!page || !isSelector(selector)) return
    const { origin } = new URL(page.head.url)
    page.hides = page.hides.filter(h => h.selector !== selector)
    this.keep(() => {
      if (!off) this.kept.putBack(origin, selector)
      // A mere position would hit something else on the site's next page.
      else if (!/nth-of-type/.test(selector)) this.kept.take(origin, { selector, label, by, ...(mode === 'blur' ? { mode } : {}) })
      else if (page.hides.length < 20) page.hides.push({ selector, label, by, ...(mode === 'blur' ? { mode } : {}) })
    })
    for (const peer of this.members.keys()) if (!peer || !this.preparing) this.tellHides(peer)
  }

  /** It holds for now, also where it cannot be written down. */
  private keep(change: () => void): void {
    try { change() } catch (err) {
      this.send('', { t: 'notice', message: `This holds only until you stop sharing. It could not be saved: ${err instanceof Error ? err.message : String(err)}` })
    }
  }

  private tellRefuse(): void { this.send('', { t: 'refuse', on: this.kept.refuseCookies }) }
  private tellDirect(): void { this.send('', { t: 'direct', on: this.kept.loadDirectly }) }
  private tellCompress(): void { this.send('', { t: 'compress', on: this.kept.compressImages }) }

  private fresh(made: Awaited<ReturnType<Site['document']>>, by: string): OpenPage {
    const head: PageHead = { ...made.head, id: randomBytes(9).toString('base64url'), by, seed: randomInt(1, 2 ** 31), now: Date.now() }
    const page: OpenPage = {
      asked: new Map(), waiting: new Set(), origins: new Set([new URL(head.url).origin]), head, html: pack(made.html, 'text/html'), blobs: made.blobs,
      records: new Map(), sockets: new Set(), bytes: 0, acted: new Set(), changedAt: 0, over: false, turnedAway: made.turnedAway, frames: new Map(), hides: [],
    }
    for (const item of made.heard) this.remember(page, item)
    return page
  }

  /** What the hoster's browser already got, so copies need not ask the site again. */
  private remember(page: OpenPage, heard: Heard): void {
    const body = heard.body ?? new Uint8Array(0)
    const { key, loose } = questionOf({ t: 'fetch', url: heard.url, method: heard.method, op: null, k: 0 }, body)
    let record = page.records.get(key)
    if (!record) page.records.set(key, record = { loose, answers: [], recent: null, wanted: new Set() })
    const answer: Answer = {
      atMs: Date.now(), sent: new TextDecoder().decode(body.subarray(0, MAX_SENT)), asked: { text: `${heard.url} ${new TextDecoder().decode(body.subarray(0, MAX_SENT))}`, view: [] },
      given: new Set(), response: Promise.resolve({ status: heard.status, headers: heard.headers, url: heard.url, bytes: heard.bytes }),
    }
    record.recent = answer
    record.answers.push(answer)
  }

  /** Ends what a page left running once nobody has it open. */
  private release(page: OpenPage | null | undefined): void {
    if (!page || page === this.page || this.tabs.some(t => t.page === page) || [...this.alone.values()].includes(page)) return
    page.over = true
    for (const { ws } of page.sockets) ws.close()
  }

  private leave(peer: string): void {
    const page = this.alone.get(peer)
    this.alone.delete(peer)
    this.aloneHistory.delete(peer)
    this.release(page)
  }
  private leaveAll(): void { for (const peer of [...this.alone.keys()]) this.leave(peer) }

  /** One member goes somewhere by themselves. Only ever a look: nothing is submitted. */
  private async openAlone(peer: string, author: string, url: string, historyJump = false): Promise<void> {
    const was = this.alone.get(peer)
    if (!was) return
    if (peer && this.fetcher.isClosed(url)) this.tellHeld(url)
    await this.filters.ready
    const made = await this.site.document({ url, method: 'GET', headers: {}, body: null, from: was.head.url, navigation: true, guest: Boolean(peer) })
    // Back with the others, or elsewhere, by now.
    if (this.alone.get(peer) !== was) return
    if (made.turnedAway) return this.send(peer, { t: 'away', url, alone: true })
    const page = this.fresh(made, author)
    this.alone.set(peer, page)
    if (!historyJump) {
      const h = this.aloneHistory.get(peer) ?? { list: [was.head.url], index: 0 }
      if (h.list[h.index] !== page.head.url) {
        h.list = [...h.list.slice(0, h.index + 1), page.head.url].slice(-MAX_HISTORY)
        h.index = h.list.length - 1
      }
      this.aloneHistory.set(peer, h)
    }
    this.release(was)
    this.give(peer, page.blobs)
    this.send(peer, { t: 'page', page: page.head, gz: page.html.gz, alone: true }, page.html.bytes)
    const h = this.aloneHistory.get(peer)
    if (h) this.send(peer, { t: 'solo-nav', canBack: h.index > 0, canForward: h.index < h.list.length - 1 })
  }

  /** The page a request belongs to, if this member has it open. */
  private pageOf(peer: string, head: Head): OpenPage | null {
    if (this.page?.head.id === head.page) return peer && this.preparing ? null : this.page
    const own = this.alone.get(peer)
    return own?.head.id === head.page ? own! : null
  }

  private tellPersonal(): void { this.send('', { t: 'personal', sites: this.fetcher.personalSites }) }

  private readonly held = new Set<string>()
  /** Something stays empty for the others because the hoster is signed in there. */
  private tellHeld(url: string): void {
    const { host } = new URL(url)
    if (this.held.has(host)) return
    this.held.add(host)
    this.send('', { t: 'held', host })
  }

  private broadcast(head: Head): void { for (const peer of this.members.keys()) this.send(peer, head) }

  /**
   * On sites where the hoster is signed in, a member gets only what the hoster's copy asked for too,
   * so that nobody reads there out of sight. The hoster can open a site to the others.
   */
  private async hosterAlso(page: OpenPage, peer: string, url: string, alone: boolean, asked: Asked = { text: url, view: [] }): Promise<boolean> {
    if (!peer) {
      if (!alone) page.asked.set(url, asked)
      for (const go of [...page.waiting]) go()
      return true
    }
    const path = url.split('?')[0]
    const has = (): boolean => !this.fetcher.isClosed(url) || page.asked.has(url) || [...page.asked].some(([u, a]) => u.startsWith(path) && sameButWindow(a, asked))
    if (has()) return true
    const ok = await new Promise<boolean>(resolve => {
      const end = (is: boolean): void => { clearTimeout(timer); page.waiting.delete(look); resolve(is) }
      const look = (): void => { if (has()) end(true) }
      const timer = setTimeout(end, TWIN_MS, false)
      page.waiting.add(look)
    })
    if (!ok) this.tellHeld(url)
    return ok
  }

  /** The document a request claims to come from has to be on the page. */
  private fromOf(page: OpenPage, head: Head): string {
    const from = str(head.from) || page.head.url
    if (!page.origins.has(new URL(from).origin)) throw new Error('Not from this page')
    return from
  }

  /** A frame from the hoster's tab, on its own behalf or for a member. */
  async receive({ head, body }: Frame): Promise<void> {
    const peer = str(head.peer)
    const { id } = head
    try {
      switch (head.t) {
        case 'hello':
          this.leave(peer)
          if (!peer) {
            this.tellPersonal()
            this.tellRefuse()
            this.tellDirect()
            this.tellCompress()
            this.send('', { t: 'trusted', origins: this.fetcher.trustedOrigins })
          }
          this.members.set(peer, memberWith(head.has, peer ? str(head.author, 200) : ''))
          // At once, so that nobody asks again while a large page is on its way.
          this.send(peer, { t: 'welcome' })
          return this.show(peer)
        case 'bye':
          this.members.delete(peer)
          for (const socket of [...(this.page?.sockets ?? [])]) for (const [k, u] of socket.users) if (u.peer === peer) this.unlisten(socket, k)
          return this.leave(peer)
        case 'alone': {
          if (!head.on) return this.leave(peer)
          if (!this.page || this.preparing) return
          this.alone.set(peer, this.page)
          for (const { users } of this.page.sockets) {
            const user = users.get(`${peer} ${Number(head.copy)}`)
            if (user) user.alone = true
          }
          return
        }
        case 'lend':
          if (peer) return
          this.fetcher.openToOthers(str(head.site, 300), Boolean(head.open))
          for (const page of [this.page, ...this.alone.values()]) for (const go of [...(page?.waiting ?? [])]) go()
          return this.tellPersonal()
        case 'open': {
          const url = str(head.url)
          this.options.guard.checkUrl(url)
          if (head.alone) return await this.openAlone(peer, str(head.author), url)
          if (peer && this.preparing) return
          if (this.mirrorActive && this.mirrorSession) {
            await this.mirrorSession.dispatch({ kind: 'navigate', url })
            return
          }
          return await this.open({
            url, method: str(head.method, 20) || 'GET', headers: head.type ? { 'content-type': str(head.type, 300) } : {},
            body: body.length ? body : null, op: str(head.op, 80) || null, author: str(head.author), newTab: Boolean(head.newTab),
          })
        }
        case 'mirror':
          if (peer) return
          return await this.setMirror(Boolean(head.on), str(head.url) || undefined)
        case 'mirror-input':
          if ((peer && this.preparing) || !this.mirrorActive) return
          if (this.mirrorSession) return await this.mirrorSession.dispatch(head.input as MirrorInput)
          if (this.extHostSessionId) {
            this.emit('ext-host-input', { sessionId: this.extHostSessionId, input: head.input as MirrorInput })
          }
          return
        case 'travel':
          if (peer && this.preparing && !head.alone) return
          if (this.mirrorActive && !head.alone) {
            const kind = (Number(head.by) || -1) < 0 ? 'back' : 'forward'
            if (this.mirrorSession) return await this.mirrorSession.dispatch({ kind })
            if (this.extHostSessionId) this.emit('ext-host-input', { sessionId: this.extHostSessionId, input: { kind } })
            return
          }
          return await this.travel(peer, str(head.author), Number(head.by) || -1, Boolean(head.alone))
        case 'tab-open': {
          if (peer && this.preparing) return
          const url = str(head.url) || this.page?.head.url || this.options.url
          this.options.guard.checkUrl(url)
          return await this.open({ url, author: str(head.author), newTab: true })
        }
        case 'tab-switch':
          if (peer && this.preparing) return
          return this.switchTab(str(head.tabId, 64))
        case 'tab-close':
          if (peer && this.preparing) return
          return this.closeTab(str(head.tabId, 64))
        case 'tab-title': {
          const tab = this.tabs.find(t => t.page?.head.id === head.pageId)
          const title = str(head.title, 120).trim()
          if (tab && title && tab.title !== title) {
            tab.title = title
            this.tellNav()
          }
          return
        }
        case 'trust':
          if (peer) return
          this.fetcher.trustOrigin(str(head.origin, 300), Boolean(head.allow))
          return
        case 'prepare': return peer ? undefined : await this.prepare(Boolean(head.on), str(head.url), str(head.author))
        case 'decide': return peer ? undefined : this.fetcher.decide(str(head.id), head.decision as ApprovalDecision)
        case 'hide': return peer && this.preparing ? undefined : this.hide(str(head.selector, 400).trim(), str(head.label, 80), str(head.author), Boolean(head.off), head.mode === 'blur' ? 'blur' : 'hide')
        case 'refuse':
          if (peer) return
          this.keep(() => this.kept.setRefuse(Boolean(head.on)))
          return this.tellRefuse()
        case 'direct':
          if (peer) return
          this.keep(() => this.kept.setDirect(Boolean(head.on)))
          return this.tellDirect()
        case 'compress':
          if (peer) return
          this.keep(() => this.kept.setCompress(Boolean(head.on)))
          this.site.setCompressImages(this.kept.compressImages)
          return this.tellCompress()
        case 'got': return this.loaded(peer, str(head.hash, 64), true, true)
        case 'need': return this.loaded(peer, str(head.hash, 64), false, head.read === true)
        case 'asset': return await this.asset(peer, head)
        case 'fetch': return await this.answer(peer, head, body)
        case 'document': {
          const page = this.pageOf(peer, head)
          if (!page) throw new Error('The page was closed')
          const from = this.fromOf(page, head)
          if (!head.inline && !(await this.hosterAlso(page, peer, str(head.url), Boolean(head.alone)))) throw new Error('Not open for you')
          if (page.origins.size < 200) page.origins.add(new URL(str(head.url)).origin)
          const guest = Boolean(peer) && this.fetcher.isClosed(str(head.url)) && !page.asked.has(str(head.url))
          const request = { url: str(head.url), method: 'GET', headers: {}, body: null, from, navigation: true, guest, embedded: true }
          let frame = head.inline ? undefined : page.frames.get(`${guest} ${request.url}`)
          if (!frame || Date.now() - frame.atMs > TOGETHER_MS || frame.atMs < page.changedAt) {
            frame = { atMs: Date.now(), made: this.filters.ready.then(() => this.site.document(request, head.inline ? new TextDecoder().decode(body) : undefined)) }
            if (!head.inline) page.frames.set(`${guest} ${request.url}`, frame)
          }
          const made = await frame.made
          this.give(peer, made.blobs)
          const html = pack(made.html, 'text/html')
          return this.send(peer, { t: 'reply', id, document: made.head, gz: html.gz }, html.bytes)
        }
        case 'cookie': return peer ? undefined : this.fetcher.setFromScript(str(head.value, 5000), str(head.url))
        case 'storage': return peer ? undefined : this.fetcher.setStorage(str(head.kind, 16), str(head.op, 16), str(head.key, 1024), str(head.value, 100_000), str(head.url))
        case 'signed-in':
          if (peer) return
          this.fetcher.signIn(str(head.url))
          return this.tellPersonal()
        case 'ws-open': return await this.openSocket(peer, head)
        case 'ws-send': return await this.sendSocket(peer, head, body)
        case 'ws-close': {
          const found = this.socketOf(peer, head)
          if (found) this.unlisten(found.socket, `${peer} ${found.user.copy}`)
        }
      }
    } catch (err) {
      if (id !== undefined) this.send(peer, { t: 'reply', id, status: 502, error: err instanceof Error ? err.message : String(err) })
      else {
        if (head.t === 'open' || head.t === 'tab-open' || head.t === 'travel') {
          const failed = { t: 'open-failed', url: str(head.url), alone: Boolean(head.alone) }
          if (head.alone || this.preparing) this.send(peer, failed)
          else this.broadcast(failed)
        }
        this.send(peer, { t: 'notice', message: head.t === 'open' || head.t === 'tab-open' ? 'That address cannot be opened.' : 'The companion could not do that.' })
      }
    }
  }

  private async asset(peer: string, head: Head): Promise<void> {
    const page = this.pageOf(peer, head)
    if (!page) throw new Error('The page was closed')
    let url = str(head.url)
    const from = this.fromOf(page, head)
    if (!peer) void this.hosterAlso(page, peer, url, Boolean(head.alone))
    let bare = Boolean(peer) && this.fetcher.isClosed(url) && !page.asked.has(url)
    const kind = (['font', 'script', 'module', 'style'].includes(str(head.kind)) ? head.kind : 'raw') as AssetKind
    // On signed-in sites (e.g. photo libraries, social feeds), harmonize 1x vs 2x Retina srcset variants with the hoster's request.
    if (bare && kind === 'raw') {
      const twin = [...page.asked.keys()].find(u => sameImageVariant(u, url))
      if (twin) {
        url = twin
        bare = false
      }
    }
    if (kind === 'module') {
      const mods = await this.site.modules([url], from, {}, Boolean(peer) && !page.asked.has(url))
      const found = [...mods].filter((m): m is [string, Blob_] => m[1] !== null)
      this.give(peer, found.map(m => m[1]))
      return this.send(peer, { t: 'reply', id: head.id, modules: Object.fromEntries(found.map(([u, b]) => [u, b.hash])) })
    }
    const { blob, status } = await this.site.asset(url, kind, from, bare)
    if (blob) this.give(peer, [blob])
    this.send(peer, { t: 'reply', id: head.id, status, hash: blob?.hash ?? null })
  }

  // ---- Requests of scripts: each copy reads for itself, and one submits for all ----

  private async answer(peer: string, head: Head, body: Uint8Array): Promise<void> {
    const page = this.pageOf(peer, head)
    if (!page) return this.send(peer, { t: 'reply', id: head.id, status: 410, error: 'The page was closed' })
    const alone = Boolean(head.alone) || page !== this.page
    const url = str(head.url)
    const method = (str(head.method, 20) || 'GET').toUpperCase()
    const op = str(head.op, 80) || null
    const request = {
      url, method, headers: (head.headers ?? {}) as Record<string, string>, body: body.length ? body : null, from: this.fromOf(page, head), op, author: str(head.author),
      guest: Boolean(peer) && !page.asked.has(url),
      mode: oneOf<Ask['mode']>(head.mode, ['cors', 'no-cors', 'same-origin']), credentials: oneOf<Ask['credentials']>(head.credentials, ['same-origin', 'include', 'omit']),
    }
    // A submission is the same one however its body differs between copies (ids, timestamps).
    const { key, loose, writes } = questionOf({ t: 'fetch', url, method, op, k: head.k }, body)
    if (writes && alone) {
      if (op) this.send(peer, { t: 'notice', message: 'Nothing was submitted: “Just me” is on.' })
      return this.send(peer, { t: 'reply', id: head.id, status: 403, headers: {}, url, gz: false })
    }
    const asked: Asked = { text: `${url} ${new TextDecoder().decode(body.subarray(0, MAX_SENT))}`, view: Array.isArray(head.view) ? head.view.slice(0, 2).map(Number) : [] }
    if (!writes && !(await this.hosterAlso(page, peer, url, alone, asked))) return this.send(peer, { t: 'reply', id: head.id, status: 403, error: 'Not open for you' })
    let record = page.records.get(key)
    if (!record) page.records.set(key, record = { loose, answers: [], recent: null, wanted: new Set() })
    const who = `${peer}${alone ? ' alone' : ''}`

    // Repeating the past: what the hoster's copy got then.
    let answer: Answer | undefined = writes && op ? record.answers[0] : Number.isInteger(head.n) && Number(head.n) >= 0 ? record.answers[Number(head.n)] : undefined
    // What a page submits by itself later on was submitted before this copy opened, if the hoster had the page
    // for longer: then that is the answer here, too.
    const sent = writes ? new TextDecoder().decode(body.subarray(0, MAX_SENT)) : ''
    if (!answer && writes && !op && peer) {
      const left = record.answers.filter(a => !a.given.has(who))
      answer = left[nearest(sent, left.map(a => a.sent))]
    }
    const { recent } = record
    if (!answer && !(writes && !peer) && recent && !recent.given.has(who) && Date.now() - recent.atMs < (writes ? SPEAKER_MS : TOGETHER_MS) && (writes || recent.atMs >= page.changedAt)) answer = recent
    // The same question from a window of another size: one answer for all, or each would see other results.
    if (!answer && !writes && !alone && !record.answers.length) {
      const near = [...page.records.values()].filter(r => r !== record && r.loose === loose).flatMap(r => r.recent && !r.answers.includes(r.recent) ? [...r.answers, r.recent] : r.answers)
      answer = near.find(a => !a.given.has(who) && (head.n === 0 && peer ? true : Date.now() - a.atMs < TOGETHER_MS && a.atMs >= page.changedAt) && sameButWindow(a.asked, asked))
    }
    if (!answer && writes && (op ? !head.mine : peer)) {
      // One copy submits for all: that of the person who acted, or the hoster's for what the page does by itself.
      answer = await new Promise<Answer | undefined>(resolve => {
        const got = (a?: Answer): void => { clearTimeout(timer); record.wanted.delete(got); resolve(a) }
        const timer = setTimeout(got, op ? AUTHOR_MS : SPEAKER_MS, undefined)
        record.wanted.add(got)
      })
      if (!answer) return this.send(peer, { t: 'reply', id: head.id, status: 504, error: 'Not submitted' })
    }
    if (!answer) {
      const made: Answer = answer = { atMs: Date.now(), sent, asked, given: new Set(), response: this.fetcher.fetch(request) }
      record.recent = made
      if (writes) record.answers.push(made)
      for (const tell of [...record.wanted]) tell(made)
      made.response = made.response.then(r => {
        page.bytes += r.bytes.length
        if (writes) page.changedAt = Date.now()
        if (r.stream) void follow(made.live = { parts: [], done: false, more: new Set() }, r.stream, () => page.over)
        return r
      })
    }
    answer.given.add(who)
    if (!writes && !peer && !alone && page.bytes < MAX_RECORDED_BYTES && !record.answers.includes(answer)) record.answers.push(answer)
    const response = await answer.response
    const { status, headers, url: finalUrl, opaque, failed } = response
    if (failed) return this.send(peer, { t: 'reply', id: head.id, status, error: headers['x-shared-browser'] })
    // Answers the hoster's browser already got are reused as they are, and still say whether others may load them.
    const file = response.open || method !== 'GET' || status !== 200 || response.stream
      ? response
      : { ...response, open: await this.fetcher.shareable(finalUrl, headers, request.from) }
    const packed = answer.packed ??= packFile(file, headers['content-type'] ?? '')
    // Addresses can be longer than the answers. The tab knows the one it asked for.
    const reply = { t: 'reply', id: head.id, status, headers, ...(finalUrl === url.split('#')[0] ? {} : { url: finalUrl }), opaque, stream: Boolean(answer.live) }
    if (writes || answer.live || packed.bytes.length < MIN_FILE_BYTES) this.send(peer, { ...reply, gz: packed.gz }, packed.bytes)
    else {
      this.give(peer, [packed], { id: head.id, url: url.split('#')[0] })
      this.send(peer, { ...reply, file: packed.hash })
    }
    if (answer.live) await this.stream(peer, head.id, answer.live)
  }

  private async stream(peer: string, id: unknown, live: Live): Promise<void> {
    for (let at = 0; this.members.has(peer); ) {
      while (at < live.parts.length) this.send(peer, { t: 'part', id }, live.parts[at++])
      if (live.done) break
      await new Promise<void>(resolve => { const go = (): void => { live.more.delete(go); resolve() }; live.more.add(go) })
    }
    this.send(peer, { t: 'part', id, end: true })
  }

  // ---- WebSockets ----
  // Each copy has its own connection, until someone's action goes out over one. A site answers an
  // action where it came in, so from then on all copies listen to that connection: the others are
  // closed, and pages connect again. Where the hoster would be the one speaking, all share from the start.

  private socketOf(peer: string, head: Head): { page: OpenPage; socket: Socket; user: User } | null {
    for (const page of new Set([this.page, this.alone.get(peer)])) {
      for (const socket of page?.sockets ?? []) {
        const user = socket.users.get(`${peer} ${Number(head.copy)}`)
        if (user && user.key === head.key) return { page: page!, socket, user }
      }
    }
    return null
  }

  /** Only its last user closes it: one person leaving must not cut off the rest. */
  private unlisten(socket: Socket, user: string): void {
    socket.users.delete(user)
    if (!socket.users.size) socket.ws.close()
  }

  private async openSocket(peer: string, head: Head): Promise<void> {
    const page = this.pageOf(peer, head)
    const user: User = { peer, copy: Number(head.copy), key: str(head.key), alone: Boolean(head.alone) }
    const id = `${peer} ${user.copy}`
    const closed = (code: number): void => this.send(peer, { t: 'ws-closed', key: user.key, copy: user.copy, code })
    if (!page) return closed(1001)
    const url = str(head.url)
    const from = this.fromOf(page, head)
    if (!(await this.hosterAlso(page, peer, url, user.alone))) return closed(1008)
    const slot = user.key.split('|').slice(0, 2).join('|')
    const strict = await this.fetcher.speaksForHoster(url, from)
    const shared = strict || (page.acted.has(slot) && !user.alone)
    const known = shared && [...page.sockets].find(s => s.shared && s.slot === slot && !s.users.has(id))
    if (known) {
      known.users.set(id, user)
      for (const { head: h, body } of known.log) this.send(peer, { ...h, key: user.key, copy: user.copy }, body)
      return
    }
    if (page.over || page.sockets.size >= MAX_SOCKETS) return closed(1013)
    const protocols = Array.isArray(head.protocols) ? head.protocols.map(p => str(p, 200)) : []
    const ws = await this.fetcher.socket(url, protocols, from)
    if (!ws) return closed(1008)
    const socket: Socket = { ws, slot, shared, strict, log: [], users: new Map([[id, user]]), sent: 0, sentOps: new Set() }
    page.sockets.add(socket)
    const all = (h: Head, body?: Uint8Array): void => {
      socket.log.push({ head: h, body })
      if (socket.log.length > MAX_SOCKET_LOG) socket.log.splice(1, 1)
      for (const u of socket.users.values()) this.send(u.peer, { ...h, key: u.key, copy: u.copy }, body)
    }
    ws.on('open', (protocol: string) => all({ t: 'ws-opened', protocol }))
    ws.on('message', (bytes: Uint8Array, binary: boolean) => all({ t: 'ws-message', binary }, bytes))
    ws.on('close', (code: number, reason: string) => {
      page.sockets.delete(socket)
      all({ t: 'ws-closed', code, reason })
    })
  }

  private async sendSocket(peer: string, head: Head, body: Uint8Array): Promise<void> {
    const found = this.socketOf(peer, head)
    if (!found) return
    const { page, socket, user } = found
    if (head.op) {
      // Sent by what someone did: from their copy alone, once.
      const id = `${str(head.op, 80)} ${Number(head.k) || 0}`
      if (!head.mine || user.alone || page !== this.page || socket.sentOps.has(id)) return
      socket.sentOps.add(id)
      if (!(await this.fetcher.ask({ url: socket.ws.url, method: 'message', author: str(head.author) }))) return
      page.acted.add(socket.slot)
      socket.shared = true
      for (const other of [...page.sockets]) {
        if (other === socket || other.shared || other.slot !== socket.slot || [...other.users.values()].every(u => u.alone)) continue
        other.ws.close()
      }
    } else if (socket.shared) {
      // Sent by the page itself: one copy speaks for all. Another that takes over starts where that one was.
      const speaker = [...socket.users.values()].find(u => !u.alone && !(socket.strict && u.peer))
      if (user !== speaker || Number(head.i) < socket.sent) return
      socket.sent = Number(head.i) + 1
    } else socket.sent = Math.max(socket.sent, Number(head.i) + 1 || 0)
    socket.ws.send(body, Boolean(head.binary))
  }

  async close(): Promise<void> {
    await this.mirrorSession?.close()
    this.mirrorSession = null
    this.mirrorActive = false
    const pages = new Set([this.page, ...this.tabs.map(t => t.page)])
    this.page = null
    this.tabs = []
    this.activeTabId = null
    this.leaveAll()
    for (const p of pages) this.release(p)
    this.fetcher.close()
    this.options.browser.off('check', this.tellCheck)
    await this.rewriter.close()
  }
}

function titleOf(htmlBytes: Uint8Array, url: string): string {
  const head = new TextDecoder().decode(htmlBytes.subarray(0, 16_384))
  const m = /<title[^>]*>([\s\S]{1,160}?)<\/title>/i.exec(head)
  if (m) {
    const clean = m[1].replace(/<[^>]*>/g, '').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/\s+/g, ' ').trim()
    if (clean) return clean.slice(0, 80)
  }
  try { return new URL(url).hostname.replace(/^www\./, '') } catch { return url.slice(0, 60) }
}

/** `has`: files the tab kept from before, each with what it takes. */
function memberWith(has: unknown, device = ''): Member {
  const files = (Array.isArray(has) ? has.slice(0, 20_000) : []).filter(Array.isArray).map(([hash, bytes]) => [str(hash, 64), Math.max(0, Number(bytes) || 0)] as const)
  return { device, has: new Map(files), bytes: files.reduce((all, [, bytes]) => all + bytes, 0), offered: new Map(), luck: new Map() }
}

async function follow(live: Live, stream: AsyncIterable<Uint8Array>, over: () => boolean): Promise<void> {
  const wake = (): void => { for (const go of [...live.more]) go() }
  try {
    for await (const part of stream) {
      if (over()) break
      live.parts.push(part)
      wake()
    }
  } catch { /* the site hung up */ }
  live.done = true
  wake()
}
