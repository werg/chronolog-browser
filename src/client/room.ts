// SPDX-License-Identifier: MIT
// One member's part in a shared browser. The room's log says who hosts, who may act, which page is
// open and what everyone did on it; the direct link to the hoster's tab brings the page itself.
import { alike, settled } from '../shared/alike.js'
import { extractCardFromMetadata } from '../shared/board.js'
import { apart, zoomOf } from './address.js'
import { HostLink } from './companion.js'
import { loadOpen } from './direct.js'
import { BlobMesh } from './mesh.js'
import { acceptChannels, openChannel, type PeerChannel, type PeerLinks } from './peers.js'
import { LiveLedger, type Signals } from './ledger.js'
import { Recorder, type ContentStore } from './recorder.js'
import { Recording, type History } from './recording.js'
import { unpack } from './unpack.js'
import { Downloads, Sandbox, type Here, type Spot } from './sandbox.js'
import type { Anchor, Approval, ApprovalDecision, BoardCard, BrowserSummary, CanvasFrame, Cover, Hide, MomentMark, NavState, PageHead, PageOp, PageRecord, Pointer, SharedLens, Sum, View } from '../types.js'
import type { Frame, Head } from '../shared/wire.js'

/** The part of a Chronolog session the view needs; `LogApplicationSession` and page sessions fit. */
export interface RoomSession {
  readonly id?: string
  readonly identity?: { readonly id?: string; readonly publicKey?: string } | null
  readonly publicKeyHex: string
  readonly signals?: Partial<Signals>
  readonly content?: ContentStore
  history?: History
  isWriter?(device: string): boolean
  submit(submission: { updates: Array<{ topic: string; command: string; input: unknown }> }): Promise<{
    materialized(): Promise<{ outcome: string; rejectionCode?: string | null }>
  }>
  readView(): Promise<{ query(topic: string, request: unknown): Promise<unknown>; release(): unknown }>
  onChange(listener: () => void): () => void
  sync?(): Promise<unknown>
}

export function sessionPrincipalId(session: Pick<RoomSession, 'id' | 'identity' | 'publicKeyHex'>): string {
  return session.id ?? session.identity?.id ?? session.publicKeyHex
}

export interface RoomHandlers {
  onSummary(summary: BrowserSummary): void
  onLink(state: LinkState): void
  onPage(sandbox: Sandbox): void
  onMoved(at: { url: string; title: string; back?: boolean; forward?: boolean }): void
  onOpening(url: string): void
  /** Opening a page failed; restores the address bar and clears the loading state. */
  onOpenFailed?(): void
  /** The site at `url` does not let a shared browser in. */
  onAway(url: string): void
  onAsk(approval: Approval): void
  onAnswered(id: string): void
  onNotice(message: string): void
  onHostEnded(reason: string): void
  /** Sites where the hoster is signed in, for the hoster to see. */
  onPersonal(sites: PersonalSite[]): void
  /** Origins the hoster clicked "Always allow here" on. */
  onTrusted?(origins: string[]): void
  /** A signed-in site held back part of the page from guests. */
  onHeld?(host: string): void
  /** Shared tabs and cross-page Back/Forward availability changed. */
  onNav?(nav: NavState): void
  /** `room.solo`, `room.behind`, `room.preparing`, `room.muted` or `room.spotlight` changed. */
  onMode(): void
  /** Who is here, or whom this person follows, changed. */
  onPresence(): void
  /** Where the others' pointers are now, in pixels of the page's frame. */
  onSpots(spots: Spot[]): void
  /** Someone pressed or spotlighted where they point. */
  onTap(device: string, ping?: boolean): void
  /** Ephemeral screen drawing stroke from a collaborator. */
  onDraw?(device: string, stroke: { id: string; pts: number[]; done?: boolean }): void
  /** The local user selected text on the page and may share it. */
  onSelected?(selection: { quote: string; at?: Anchor } | null): void
  /** A collaborator shared a text highlight. */
  onHighlight?(device: string, quote: string): void
  /** The hoster invited this person to take over hosting. */
  onHandoff?(from: string, url: string): void
  /** Someone wants everyone to see what they see. */
  onGather(device: string): void
  /** Someone who may only watch asks the hoster for control. */
  onHand(device: string): void
  /** What was taken off the page, all of it. */
  onHides(hides: Hide[]): void
  /** A cookie box was answered by itself, with the button of that name. */
  onRefused(label: string): void
  /** Someone's copy was compared with the hoster's: `same` is null where that is not known any more. */
  onMatch(device: string, same: boolean | null): void
  /** Where the element is that would go, while this person points at one. */
  onPicking(box: { x: number; y: number; width: number; height: number } | null): void
  onLook?(look: { leftovers: Array<{ selector: string; text: string }>; scrollLocked: boolean; contentHidden: boolean }): void
  /** A shared lens actionGuard paused a destructive click/submit and needs confirmation UI. */
  onGuardConfirm?(req: { id: string; guard: { id: string; selector: string; message: string }; label: string }): void
  /** Zero-CLI extension-hosted tab input to forward back via window.postMessage. */
  onExtensionHostInput?(sessionId: string, input: Record<string, unknown>): void
}
export interface PersonalSite { site: string; /** The others' copies may read there by themselves. */ open: boolean }
interface Page { sandbox: Sandbox; head: PageHead; html: string; seq: number }
export type LinkState = 'none' | 'connecting' | 'open' | 'failed'

const RELOAD_EVERY_MS = 30_000
/** A new link is greeted until the hoster answers, and dialed again after this many tries. */
const HELLO_MS = 1000
const HELLOS = 12
const DRAFT_MS = 25
/** Before a copy starts over because its order turned out wrong: others may follow. */
const SETTLE_MS = 400
const REST_MS = 2_000
/** How long a fresh copy may take to open, and to repeat everything. */
const SYNC_MS = 20_000
const COVER_MS = 12_000
const ANSWER_MS = 15_000
/** Everyone says this often that they are here, and is gone after so long without a word. */
const BEAT_MS = 5_000
const GONE_MS = 16_000
/** Entries made at the same time may still change places: look this far back. */
const REORDER = 200
/** Pages go on loading after they opened: they are looked at this often, until nothing new comes. */
const SETTLED_MS = 3_000
const MAX_LOOKS = 10
/** After so long without a turn of the wheel, a map has written into the address where it is. */
const ZOOMED_MS = 1_500

export const newId = (): string => Array.from(crypto.getRandomValues(new Uint8Array(9)), b => b.toString(36).padStart(2, '0')).join('')

export function refusal(code: string): string {
  if (code.includes('seat_required')) return 'You are watching only. Ask the person sharing for control.'
  if (code.includes('host_only')) return 'Only the person sharing can change that.'
  if (code.includes('host_taken')) return 'Someone else is sharing already.'
  if (code.includes('too_large')) return 'That is too large to share.'
  if (code.includes('not_sharing')) return 'The person sharing has stopped.'
  if (code.includes('room_full')) return 'This shared browser is full.'
  return `The room refused this (${code}).`
}

export class Room {
  summary: BrowserSummary | null = null
  link: LinkState = 'none'
  host: HostLink | null = null
  /** The shared page's frame, with where it stands in the log. */
  page: Page | null = null
  /** A fresh copy of the same page, being brought up to date out of sight. */
  private spare: Page | null = null
  /** "Just me": a copy that nobody else sees, while the shared one follows the others out of sight. */
  solo: Page | null = null
  /** Someone did something that the page here has no place for. */
  behind = false
  /** The person sharing has the page alone for now: nothing of it goes to the others or into the log. */
  preparing = false
  /** Shared tabs and cross-page navigation availability. */
  nav: NavState = { tabs: [], canBack: false, canForward: false }
  private soloNav = { canBack: false, canForward: false }
  private docNav = { back: false, forward: false }
  /** Local page mute (keeps call audio clean without muting others). */
  muted = false
  /** Non-destructive spotlight pointer mode. */
  spotlight = false
  /** Live Host DOM Mirror mode (script-free DOM stream from host browser). */
  mirror = false
  /** Data Saver: compress large >250kB photos to WebP on companion. */
  compress = false
  /** Hoster's stage dimensions for 1-to-1 responsive breakpoint matching. */
  hostViewport: { w: number; h: number } | null = null
  /** Device key currently choosing a file in a native file picker, if any. */
  filePickerBy: string | null = null
  /** Origins where submissions are always allowed while sharing. */
  trustedOrigins: string[] = []
  /** Who each member is currently following. */
  readonly followMap = new Map<string, string | null>()
  channel: PeerChannel | null = null
  /** What is not recorded is known only to the tabs taking part. */
  private readonly unlogged: LiveLedger
  private logged: BrowserSummary | null = null
  private stale = true
  private recorder: Recorder | null = null
  private personal: PersonalSite[] = []
  /** This person agreed to take part in the sharing that began then. */
  private consent = 0
  private label = ''
  private readonly answers = new Map<string, (code: string | null) => void>()
  private readonly downloads = new Downloads()
  private readonly mesh: BlobMesh
  private ownViewport: { w: number; h: number } | null = null
  private pendingHighlight: { url: string; anchor: Anchor } | null = null
  private directExtSessionId: string | null = null
  private stopAccepting: (() => void) | null = null
  private readonly off: () => void
  private closed = false
  private refreshing = false
  private awaiting: Array<{ resolve: () => void; reject: (err: unknown) => void }> = []
  private incoming: Promise<unknown> = Promise.resolve()
  private lastReload = 0
  private linking: string | null = null
  /** Actions made before this device's log knew their page, or before the hoster shows it. */
  private held: PageOp[] = []

  private readonly selfId: string

  constructor(
    private readonly session: RoomSession,
    private readonly topic: string,
    private readonly links: PeerLinks | null,
    private readonly on: RoomHandlers,
  ) {
    this.selfId = sessionPrincipalId(session)
    this.mesh = new BlobMesh(links, this.downloads)
    this.unlogged = new LiveLedger(this.selfId, topic, session.signals?.send ? (session.signals as Signals) : undefined, device => session.isWriter?.(device) ?? false, () => void this.refresh(false).catch(() => {}))
    this.unlogged.tell = head => this.host?.broadcast(head)
    const off = session.onChange(() => void this.refresh().catch(() => {}))
    const leave = (): void => {
      this.unlogged.finish()
      void this.recorder?.close()
    }
    addEventListener('pagehide', leave)
    const beat = setInterval(() => this.beat(), BEAT_MS)
    this.off = () => {
      off()
      clearInterval(beat)
      removeEventListener('pagehide', leave)
    }
  }

  // ---- The log ----

  /** One entry where this sharing is written down. */
  async write(command: string, input: Record<string, unknown> = {}): Promise<boolean> {
    try {
      const code = this.summary?.live ? await this.writeLive(command, input) : await this.writeLog(command, input)
      if (!code) return true
      if (!code.includes('stale_page')) this.on.onNotice(refusal(code))
    } catch (err) {
      if (!this.closed) this.on.onNotice(`Not saved: ${err instanceof Error ? err.message : String(err)}`)
    }
    return false
  }

  private async writeLog(command: string, input: Record<string, unknown>): Promise<string | null> {
    const op = await this.session.submit({ updates: [{ topic: this.topic, command, input: { ...input, cmd: command } }] })
    // The others need not wait for their next look at the log.
    if (!this.summary?.live) this.tellAll({ t: 'poke' })
    const { outcome, rejectionCode } = await op.materialized()
    return outcome === 'accepted' && !rejectionCode ? null : String(rejectionCode ?? outcome)
  }

  private async writeLive(command: string, input: Record<string, unknown>): Promise<string | null> {
    if (this.host) return this.unlogged.write(this.selfId, command, input)
    const { channel } = this
    if (!channel) throw new Error('no connection to the person sharing')
    const id = newId()
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.answers.delete(id); reject(new Error('the person sharing did not answer')) }, ANSWER_MS)
      this.answers.set(id, code => { clearTimeout(timer); this.answers.delete(id); resolve(code) })
      channel.send({ t: 'do', id, command, input })
    })
  }

  private async query<T>(query: string, args?: unknown): Promise<T> {
    const view = await this.session.readView()
    try { return (await view.query(this.topic, { query, arguments: args })) as T } finally { await view.release() }
  }

  /**
   * `log`: that may have changed, and not only what is not recorded. Done once everything up to now
   * is in; a busy room may keep this going forever.
   */
  refresh(log = true): Promise<void> {
    if (this.closed) return Promise.resolve()
    this.stale ||= log
    const done = new Promise<void>((resolve, reject) => { this.awaiting.push({ resolve, reject }) })
    if (!this.refreshing) void this.refreshAll()
    return done
  }

  private async refreshAll(): Promise<void> {
    this.refreshing = true
    while (this.awaiting.length) {
      const these = this.awaiting.splice(0)
      try {
        if (!this.closed) await this.refreshOnce()
        for (const { resolve } of these) resolve()
      } catch (err) {
        this.stale = true
        for (const { reject } of these) reject(err)
      }
    }
    this.refreshing = false
  }

  private async refreshOnce(): Promise<void> {
    if (this.stale || !this.logged) {
      this.stale = false
      this.logged = await this.query<BrowserSummary>('summary')
    }
    if (this.closed) return
    // Whoever began last shares.
    const { logged, unlogged: { summary: live } } = this
    const s = this.summary = live && (!logged.host || live.since >= logged.since) ? live : logged
    this.relink()
    await this.catchUp()
    const lenses = s.lenses ?? []
    for (const p of [this.page, this.spare, this.solo]) {
      if (!p) continue
      if (p !== this.solo) this.allow(p.sandbox)
      p.sandbox.setLenses(lenses)
    }
    this.on.onSummary(s)
    if (s.page && this.held.length) for (const op of this.held.splice(0)) this.act(op)
  }

  /** Brings the open page to where the log is. */
  private async catchUp(): Promise<void> {
    if (this.spare) await this.bring(this.spare)
    if (this.page) await this.bring(this.page)
  }

  private async bring(page: Page): Promise<void> {
    if (this.summary?.page?.id !== page.head.id) return
    const after = Math.max(0, page.seq - REORDER)
    const ops = this.summary.live ? this.unlogged.ops(page.head.id, after) : await this.query<PageOp[]>('ops', { pageId: page.head.id, after })
    if (page !== this.page && page !== this.spare) return
    const seq = Math.max(page.seq, ...ops.map(o => o.seq ?? 0))
    if (seq > page.seq) this.recorder?.hurry()
    page.seq = seq
    page.sandbox.perform(ops, after)
    const turned = ops.findLast(o => o.kind === 'wheel')
    if (turned && (!this.turned || this.turned.pageId !== turned.pageId || (turned.seq ?? 0) > (this.turned.seq ?? 0))) {
      this.turned = turned
      this.nudges = 0
      this.level()
    }
  }

  /** The last turn of the wheel that zoomed a map. */
  private turned: PageOp | null = null
  private nudges = 0
  private leveling: ReturnType<typeof setTimeout> | undefined
  /**
   * Maps make more or less of the same turns, by how busy a computer is. So whoever turned the wheel
   * sets how far in the map is, and a copy that ended up elsewhere gets there turn by turn, at the same spot.
   */
  private level(): void {
    clearTimeout(this.leveling)
    this.leveling = setTimeout(() => {
      const { turned, page } = this
      if (!turned || this.closed || this.solo || this.preparing || turned.pageId !== page?.head.id || turned.author === this.selfId || this.nudges >= 8) return
      const [mine, theirs] = [this.address, this.addresses.get(String(turned.author)) ?? ''].map(zoomOf)
      if (mine == null || theirs == null || Math.abs(theirs - mine) < 0.5) return
      this.nudges++
      page.sandbox.nudge(turned, theirs > mine)
      this.level()
    }, ZOOMED_MS)
  }

  get isHost(): boolean { return this.summary?.host === this.selfId }
  mayAct(device = this.selfId): boolean { return device === this.summary?.host || this.summary?.seats[device]?.role === 'controller' }
  get isMember(): boolean { return this.isHost || Boolean(this.summary?.seats[this.selfId]) }

  // ---- The link to the hoster ----

  /** Keeps this tab linked to whoever hosts now. */
  private relink(): void {
    const s = this.summary!
    const wanted = s.host && !this.isHost && (this.isMember || (s.live && this.consent === s.since)) ? `${s.host} ${s.hostSession} ${s.since}` : null
    if (this.host && !this.isHost) this.stopHosting()
    if (wanted === this.linking) return
    this.linking = wanted
    this.channel?.close()
    this.channel = null
    if (!wanted) {
      if (!this.host) {
        this.setLink('none')
        this.showNothing()
      }
      return
    }
    if (!this.links) return this.setLink('failed')
    void this.dial(wanted, s.host!, s.hostSession)
  }

  private async dial(wanted: string, device: string, session: string | null): Promise<void> {
    for (let wait = 1000; !this.closed && this.linking === wanted; wait = Math.min(wait * 2, 15_000)) {
      this.setLink('connecting')
      try {
        let heard = false
        const channel = await openChannel(this.links!, device, session, frame => {
          // Pokes go to every link, also to one that is not let in yet.
          if (frame.head.t === 'welcome' && !heard) {
            heard = true
            this.tellHere({ hi: true })
          }
          this.incoming = this.incoming.then(() => this.hear(frame)).catch(() => {})
        })
        if (this.linking !== wanted || this.closed) return channel.close()
        this.channel = channel
        const over = new Promise<void>(resolve => { channel.onclose = resolve })
        // The hoster answers once its own log knows this member. No answer at all: it may never have seen these streams.
        let asked = 0
        const hello = (): void => {
          if (heard) return
          if (asked++ === HELLOS) return channel.close()
          if (this.summary?.live) channel.send({ t: 'do', id: '', command: 'join', input: { label: this.label } })
          channel.send({ t: 'hello', has: this.downloads.has })
        }
        hello()
        const again = setInterval(hello, HELLO_MS)
        this.setLink('open')
        await over
        clearInterval(again)
        if (this.channel === channel) this.channel = null
        this.unlogged.lost()
        this.downloads.giveUp()
        this.setSolo(false)
        this.nobodyHere()
        wait = 500
      } catch { /* tried again below */ }
      if (this.linking !== wanted || this.closed) return
      this.setLink('failed')
      await new Promise(r => setTimeout(r, wait))
    }
  }

  private setLink(state: LinkState): void {
    if (state === this.link) return
    this.link = state
    this.on.onLink(state)
  }

  /** To the companion: over loopback for the hoster, over the direct link for everyone else. */
  private send = (head: Head, body?: Uint8Array): void => { if (this.host) this.host.send(head, body); else this.channel?.send(head, body) }

  private tellAll(head: Head): void { if (this.host) this.host.broadcast(head); else this.channel?.send(head) }

  // ---- Hosting ----

  /** Whether sharing without a record is possible here, and whether a record can be played back. */
  get canGoLive(): boolean { return this.unlogged.available && Boolean(this.links) }
  get canRecord(): boolean { return Boolean(this.session.content && this.session.history) }

  async join(label: string): Promise<boolean> {
    if (!this.summary?.live) return this.write('join', { label })
    this.consent = this.summary.since
    this.label = label
    this.relink()
    return true
  }

  async startHosting({ url, code, newcomers, label, record, keepRoom = false }: { url: string; code: string; newcomers: 'controller' | 'viewer'; label: string; record: boolean; keepRoom?: boolean }): Promise<void> {
    const host = await HostLink.connect(url, code, this.selfId, {
      onFrame: frame => { this.incoming = this.incoming.then(() => this.hear(frame)).catch(() => {}) },
      onLive: (from, frame) => this.live(from, frame),
      onLeft: device => {
        const head = { t: 'here', by: device, gone: true }
        this.host?.broadcast(head)
        this.meet(head)
      },
      mayAct: device => this.mayAct(device),
      isMember: device => Boolean(this.summary?.seats[device]),
      onSum: (from, head) => void this.compare(from, head),
      onDo: (device, { id, command, input }) => {
        const mine = ['join', 'op', 'pin', 'unpin', 'vote', 'mark'].includes(String(command)) ? this.unlogged.write(device, String(command), (input ?? {}) as Record<string, unknown>) : 'browser:host_only'
        if (this.unlogged.summary) this.summary = this.unlogged.summary
        return [...(command === 'join' && !mine ? [this.unlogged.whole] : []), { t: 'did', id, code: mine }]
      },
      onClose: reason => {
        if (this.host !== host) return
        this.stopHosting()
        this.on.onHostEnded(reason)
      },
    })
    this.host = host
    // Before anyone can know of it: where links are already up, the others dial at once, and streams nobody listens for are lost.
    if (this.links) this.stopAccepting = acceptChannels(this.links, channel => host.welcome(channel))
    const since = Math.max(Date.now(), (this.summary?.host ? this.summary.since : 0) + 1)
    const session = this.session.signals?.session ?? null
    if (record) {
      const { content } = this.session
      if (content && this.canRecord) this.recorder = new Recorder(content, this.downloads, async (pageId, ref) => !(await this.writeLog('keep', { pageId, ref })), url => this.isPersonal(url), message => this.on.onNotice(message))
      const code = await this.writeLog('host', { session, since, takeOver: true, keepRoom, newcomers, label })
      if (code) {
        this.stopHosting()
        throw new Error(refusal(code))
      }
    } else this.unlogged.host({ session, newcomers, label }, since)
    await this.refresh()
    host.send({ t: 'hello', has: this.downloads.has })
  }

  private stopHosting(): void {
    this.stopAccepting?.()
    this.stopAccepting = null
    const { host, recorder } = this
    this.host = null
    this.recorder = null
    this.unlogged.finish()
    host?.close()
    this.nobodyHere()
    this.showNothing()
    void recorder?.close()
  }

  private isPersonal(url: string): boolean {
    const { hostname } = new URL(url)
    return this.personal.some(({ site }) => hostname === site || hostname.endsWith(`.${site}`))
  }

  async stopSharing(): Promise<void> {
    // The last words belong to it: once sharing is over, the log takes no more.
    await this.page?.sandbox.finish()
    await this.acting
    this.host?.send({ t: 'stop' })
    if (this.isHost && !this.summary?.live) await this.write('unhost')
    this.stopHosting()
  }

  // ---- Recordings ----

  /** The pages whose contents are in the log, oldest first. */
  async recordings(): Promise<PageRecord[]> { return this.canRecord ? (await this.query<PageRecord[]>('pages')).filter(p => p.kept) : [] }

  async marks(pageId?: string): Promise<MomentMark[]> {
    if (this.summary?.live) return (this.summary.marks ?? []).filter(m => !pageId || m.pageId === pageId)
    return this.canRecord ? await this.query<MomentMark[]>('marks', pageId ? { pageId } : {}) : []
  }

  load(record: PageRecord): Promise<Recording> { return Recording.load(record, this.topic, options => this.session.history!(options), this.session.content!) }

  /** Whether the others' copies may read at a site by themselves, with this hoster's account. */
  lend(site: string, open: boolean): void { this.host?.send({ t: 'lend', site, open }) }

  /** Allows or revokes "Always allow here" for an origin. */
  trustOrigin(origin: string, allow: boolean): void { this.host?.send({ t: 'trust', origin, allow }) }

  /** Toggles live Host DOM Mirror mode (best for anti-bot sites & personalized feeds). */
  setMirror(on: boolean, url?: string): void { this.host?.send({ t: 'mirror', on, ...(url ? { url } : {}) }) }

  /** Toggles Data Saver image compression for large photos on the companion. */
  setCompress(on: boolean): void { this.host?.send({ t: 'compress', on }) }

  decide(id: string, decision: ApprovalDecision): void { this.host?.send({ t: 'decide', id, decision }) }

  /** Takes something off (or blurs it on) the page on every copy, or puts it back. Whoever may click may do this. */
  hide(selector: string, label: string, off = true, mode: 'hide' | 'blur' = 'hide'): void { if (this.mayAct()) this.send({ t: 'hide', selector, label, off, ...(mode === 'blur' ? { mode } : {}) }) }
  pick(on: boolean, mode: 'hide' | 'blur' | 'clip' = 'hide'): void { if (this.mayAct() || mode === 'clip') this.page?.sandbox.pick(on, mode) }

  /** Applies or updates a shared multiplayer Web Lens across everyone's view. */
  applyLens(lens: SharedLens): Promise<boolean> { return this.write('lens', { action: 'upsert', id: lens.id, lens }) }
  toggleLens(id: string, enabled: boolean): Promise<boolean> { return this.write('lens', { action: 'toggle', id, enabled }) }
  removeLens(id: string): Promise<boolean> { return this.write('lens', { action: 'remove', id }) }

  /** Clips a card from any shared tab onto the multi-tab Synthesis Board. */
  addBoardCard(meta: { url: string; title: string; text: string; image?: string; structuredHtml?: string; attributes?: Record<string, string>; anchor?: Anchor | null; notes?: string }): Promise<boolean> {
    const activeTab = this.nav.tabs.find(t => t.active)
    const extracted = extractCardFromMetadata({
      url: meta.url,
      tabId: activeTab?.id ?? '',
      title: meta.title,
      text: meta.text,
      image: meta.image,
      structuredHtml: meta.structuredHtml,
      attributes: meta.attributes,
      anchor: meta.anchor ?? null,
      addedBy: this.selfId,
      now: Date.now(),
    })
    return this.write('board-add', { card: { ...extracted, id: newId(), ...(meta.notes ? { notes: meta.notes } : {}) } })
  }
  voteBoardCard(id: string, delta: 1 | -1 = 1): Promise<boolean> { return this.write('board-vote', { id, delta }) }
  noteBoardCard(id: string, notes: string): Promise<boolean> { return this.write('board-note', { id, notes }) }
  removeBoardCard(id: string): Promise<boolean> { return this.write('board-remove', { id }) }
  /** Replies to a sandbox actionGuard confirmation prompt. */
  replyGuard(id: string, allowed: boolean): void { this.shown?.sandbox.replyGuard(id, allowed) }
  /** Applies a temporary local-only lens preview on this user's sandbox without broadcasting to the room. */
  previewLensLocal(lens: SharedLens): void {
    const merged = [...(this.summary?.lenses ?? []).filter(l => l.id !== lens.id), { ...lens, enabled: true }]
    this.shown?.sandbox.setLenses(merged)
  }
  /** Jumps back to the source tab/URL of a Synthesis Board card and highlights its anchored element once loaded. */
  jumpToBoardCard(card: BoardCard): void {
    if (card.anchor) this.pendingHighlight = { url: card.url, anchor: card.anchor }
    const existingTab = card.tabId ? this.nav.tabs.find(t => t.id === card.tabId) : this.nav.tabs.find(t => t.url === card.url)
    if (existingTab && !existingTab.active) this.switchTab(existingTab.id)
    else if (this.address !== card.url) this.open(card.url)
    else if (card.anchor) {
      this.pendingHighlight = null
      this.page?.sandbox.highlight(card.anchor, '#0f5c6e')
    }
  }
  /** Zero-CLI Extension Room-Tab Hosting: receives a live DOM snapshot directly from extension/content.js. */
  acceptExtensionSnapshot(sessionId: string, snapshot: {
    url: string; title?: string; html: string; viewport?: { w: number; h: number }; canvasFrames?: CanvasFrame[]; incremental?: boolean; patches?: Array<{ selector: string; text?: string; attrs?: Record<string, string | null> }>
  }): void {
    if (!snapshot?.url || !snapshot?.html) return
    this.directExtSessionId = sessionId
    this.mirror = true
    if (snapshot.viewport?.w && snapshot.viewport?.h) this.hostViewport = { w: snapshot.viewport.w, h: snapshot.viewport.h }
    const head: PageHead = {
      id: this.page?.sandbox.mirror ? this.page.head.id : newId(),
      url: snapshot.url,
      status: 200,
      needs: [],
      cookies: [],
      by: this.selfId,
      seed: 1,
      now: Date.now(),
    }
    const sameUrl = Boolean(this.page?.sandbox.mirror && this.page.head.url === snapshot.url)
    if (sameUrl && this.page) {
      this.page.head = head
      this.page.html = snapshot.html
      this.on.onMoved({ url: snapshot.url, title: snapshot.title || snapshot.url })
      void this.page.sandbox.patchMirror(head, snapshot.html, snapshot.canvasFrames, snapshot.incremental ? { patches: snapshot.patches } : undefined)
    } else {
      this.show(head, snapshot.html, false, true)
      if (snapshot.canvasFrames?.length) void this.page?.sandbox.patchMirror(head, snapshot.html, snapshot.canvasFrames)
    }
  }
  stopExtensionHost(sessionId: string): void {
    if (this.directExtSessionId !== sessionId) return
    this.directExtSessionId = null
  }

  /** Pins the current page to the shared shortlist. */
  pinCurrent(note = ''): Promise<boolean> {
    const url = this.address || this.shown?.head.url
    if (!url) return Promise.resolve(false)
    const active = this.nav.tabs.find(t => t.active)
    const title = active?.title || (() => { try { return new URL(url).hostname } catch { return url } })()
    return this.write('pin', { id: newId(), url, title, note })
  }
  unpin(id: string): Promise<boolean> { return this.write('unpin', { id }) }
  votePin(id: string): Promise<boolean> { return this.write('vote', { id }) }
  bookmarkMoment(label: string): Promise<boolean> { return this.write('mark', { id: newId(), label }) }

  /** Invites another participant to seamlessly take over hosting. */
  handoffTo(device: string): void {
    if (!this.isHost) return
    const url = this.address || this.page?.head.url || ''
    this.tellHere({ handoff: device, hu: url })
  }

  /** Broadcasts an ephemeral screen drawing stroke over WebRTC. */
  sendStroke(stroke: { id: string; pts: number[]; done?: boolean }): void {
    if (this.solo || this.preparing || !this.page) return
    this.tellHere({ draw: stroke, page: this.page.head.id })
  }

  /** Broadcasts an ephemeral shared text highlight over WebRTC. */
  shareHighlight(quote: string, at: Anchor | undefined, color: string): void {
    if (this.solo || this.preparing || !this.page) return
    this.page.sandbox.highlight(at ?? null, color)
    this.tellHere({ hl: { quote, at: at ?? null, color }, page: this.page.head.id })
  }

  /** Reports this tab's stage size so guests can match the hoster's responsive breakpoint. */
  reportViewport(w: number, h: number): void {
    const width = Math.round(w)
    const height = Math.round(h)
    if (width < 100 || height < 100) return
    if (this.ownViewport?.w === width && this.ownViewport?.h === height) return
    this.ownViewport = { w: width, h: height }
    if (this.isHost && this.host) this.tellHere({ vp: [width, height] })
  }

  setMuted(on: boolean): void {
    this.muted = on
    for (const p of [this.page, this.spare, this.solo]) p?.sandbox.setMuted(on)
    this.on.onMode()
  }

  setSpotlight(on: boolean): void {
    this.spotlight = on
    for (const p of [this.page, this.spare, this.solo]) p?.sandbox.setSpotlight(on)
    this.on.onMode()
  }

  unlockScroll(): void { this.shown?.sandbox.unlockScroll() }

  get canBack(): boolean { return this.docNav.back || (this.solo ? this.soloNav.canBack : this.nav.canBack) }
  get canForward(): boolean { return this.docNav.forward || (this.solo ? this.soloNav.canForward : this.nav.canForward) }

  openTab(url?: string): void { if (!this.solo && this.mayAct()) this.send({ t: 'tab-open', ...(url ? { url } : {}) }) }
  switchTab(tabId: string): void { if (!this.solo && this.mayAct()) this.send({ t: 'tab-switch', tabId }) }
  closeTab(tabId: string): void { if (!this.solo && this.mayAct()) this.send({ t: 'tab-close', tabId }) }

  // ---- Whether the others see what the hoster sees ----

  /** Whether the hoster's copy answers cookie boxes by itself, always with only what is necessary. */
  refuses = false
  setRefuse(on: boolean): void { this.host?.send({ t: 'refuse', on }) }

  /** Whether the others' tabs load what is public from the site by themselves. */
  direct = false
  setDirect(on: boolean): void { this.host?.send({ t: 'direct', on }) }
  private seenBySites = false
  /** A public file: from the site, or else from the hoster after all. */
  private async loadPublic(frame: Frame): Promise<void> {
    const { channel } = this
    const { head } = frame
    const hash = String(head.hash)
    this.downloads.expect(hash)
    if (!this.seenBySites) {
      this.seenBySites = true
      this.on.onNotice('Public parts of the page come straight from the site here, so it sees your internet address.')
    }
    const url = head.url ?? [this.page, this.solo, this.spare].map(p => p?.sandbox.addressOf(head.of)).find(Boolean)
    const got = await loadOpen({ ...frame, head: { ...head, url } })
    const body = typeof got === 'boolean' ? null : got
    if (body) this.downloads.add({ head: { t: 'blob', hash, type: head.type, gz: false }, body })
    channel?.send(body ? { t: 'got', hash } : { t: 'need', hash, read: got })
  }

  /** Fetches a SHA-256-verified blob from a sibling peer in the room's WebRTC mesh, falling back to hoster. */
  private async loadFromPeer(frame: Frame): Promise<void> {
    const { channel } = this
    const { head } = frame
    const hash = String(head.hash)
    const from = String(head.from ?? '')
    this.downloads.expect(hash)
    const got = from ? await this.mesh.fetchFromPeer(from, hash) : null
    if (got) this.downloads.add(got)
    channel?.send(got ? { t: 'got', hash } : { t: 'need', hash, read: false })
  }
  private allow(sandbox: Sandbox): void { sandbox.allow(this.mayAct(), Boolean(this.host), Boolean(this.host) && this.refuses) }
  /** What lies over the page, as someone would see it who comes now. */
  covers(): Promise<Cover[]> { return this.page?.sandbox.coverings() ?? Promise.resolve([]) }

  /** By device: whether its copy shows the same as the hoster's. */
  readonly matches = new Map<string, boolean>()

  /** A copy that just opened still repeats what was done before: nothing to look at yet, nor to click. */
  catching = false
  private async settle(sandbox: Sandbox): Promise<void> {
    await this.refresh().catch(() => {})
    if (sandbox !== this.page?.sandbox || !sandbox.hasPast) return
    this.catching = true
    this.on.onMode()
    await Promise.race([sandbox.sync(), new Promise(r => setTimeout(r, SYNC_MS))])
    if (sandbox !== this.page?.sandbox) return
    this.catching = false
    this.on.onMode()
  }

  /** Tells the hoster what this copy shows, once it had time to get there. */
  private async report(sandbox: Sandbox, again: boolean): Promise<void> {
    await sandbox.sync()
    let sum: Sum | null = null
    for (let i = 0, still = false; i < MAX_LOOKS && !still; i++) {
      await new Promise(r => setTimeout(r, SETTLED_MS))
      if (this.host || this.solo || this.preparing || sandbox !== this.page?.sandbox) return
      const now = await sandbox.sum()
      still = Boolean(sum && settled(sum, now))
      sum = now
    }
    if (this.page && sandbox === this.page.sandbox) this.channel?.send({ t: 'sum', page: this.page.head.id, sum, again })
  }

  private async compare(from: PeerChannel, head: Head): Promise<void> {
    const { page } = this
    if (!page || this.preparing || head.page !== page.head.id) return
    const mine = await page.sandbox.sum()
    if (page !== this.page) return
    const same = alike(mine, head.sum as Sum)
    if (!same && !head.again) return from.send({ t: 'again', page: page.head.id })
    this.matches.set(from.device, same)
    this.on.onMatch(from.device, same)
  }

  /** The hoster sees something else: this copy opens anew and repeats what was done. */
  private async retry(): Promise<void> {
    const { page } = this
    if (!page || this.solo) return
    if (!page.sandbox.holdsSecret) this.catchUpNow()
    for (let i = 0; this.spare && i < 300; i++) await new Promise(r => setTimeout(r, 100))
    if (this.page?.head.id === page.head.id) await this.report(this.page.sandbox, true)
  }

  // ---- Frames ----

  private async hear(frame: Frame): Promise<void> {
    const { head, body } = frame
    switch (head.t) {
      case 'blob': return this.downloads.add(frame)
      case 'offer': return this.host ? undefined : void this.loadPublic(frame)
      case 'peer-blob': return this.host ? undefined : void this.loadFromPeer(frame)
      case 'drop': return this.downloads.drop(head.hashes as string[])
      case 'mirror-state':
        this.mirror = Boolean(head.on)
        return this.on.onMode()
      case 'mirror-frame': {
        this.mirror = true
        const pageHead = head.page as PageHead
        const html = new TextDecoder().decode(await unpack(body, Boolean(head.gz)))
        const frames = Array.isArray(head.canvasFrames) ? head.canvasFrames as CanvasFrame[] : undefined
        if (head.viewport && typeof head.viewport === 'object') {
          const vp = head.viewport as { w?: number; h?: number }
          if (vp.w && vp.h) this.hostViewport = { w: Number(vp.w), h: Number(vp.h) }
        }
        this.show(pageHead, html, false, true)
        if (frames?.length) void this.page?.sandbox.patchMirror(pageHead, html, frames)
        return
      }
      case 'mirror-patch': {
        const frames = Array.isArray(head.canvasFrames) ? head.canvasFrames as CanvasFrame[] : undefined
        if (!this.page?.sandbox.mirror) {
          const pageHead = head.page as PageHead
          const html = new TextDecoder().decode(await unpack(body, Boolean(head.gz)))
          this.show(pageHead, html, false, true)
          if (frames?.length) void this.page?.sandbox.patchMirror(pageHead, html, frames)
          return
        }
        const pageHead = head.page as PageHead
        const html = new TextDecoder().decode(await unpack(body, Boolean(head.gz)))
        this.page.head = pageHead
        this.page.html = html
        if (head.viewport && typeof head.viewport === 'object') {
          const vp = head.viewport as { w?: number; h?: number }
          if (vp.w && vp.h) this.hostViewport = { w: Number(vp.w), h: Number(vp.h) }
        }
        this.on.onMoved({ url: pageHead.url, title: String(head.title ?? '') })
        return this.page.sandbox.patchMirror(pageHead, html, frames)
      }
      case 'page':
        this.mirror = false
        if (!head.alone) {
          this.preparing = Boolean(head.preparing)
          this.recorder?.open(head.page as PageHead, body, Boolean(head.gz), this.preparing)
        }
        return this.show(head.page as PageHead, new TextDecoder().decode(await unpack(body, Boolean(head.gz))), Boolean(head.alone))
      case 'hides':
        await this.page?.sandbox.take(frame)
        await this.spare?.sandbox.take(frame)
        if (head.page === this.page?.head.id) this.on.onHides(head.hides as Hide[])
        return
      case 'again': return head.page === this.page?.head.id ? void this.retry() : undefined
      case 'preparing':
        this.preparing = true
        this.setSolo(false)
        this.on.onSpots([])
        return this.on.onMode()
      case 'opening': return this.solo ? undefined : this.on.onOpening(String(head.url))
      case 'open-failed': return Boolean(head.alone) === Boolean(this.solo) ? this.on.onOpenFailed?.() : undefined
      case 'away': return Boolean(head.alone) === Boolean(this.solo) ? this.on.onAway(String(head.url)) : undefined
      case 'nav':
        this.nav = head.nav as NavState
        this.on.onNav?.(this.nav)
        return this.on.onMode()
      case 'solo-nav':
        this.soloNav = { canBack: Boolean(head.canBack), canForward: Boolean(head.canForward) }
        return this.on.onMode()
      case 'trusted':
        this.trustedOrigins = Array.isArray(head.origins) ? head.origins.map(String) : []
        return this.on.onTrusted?.(this.trustedOrigins)
      case 'refuse':
        if (!this.host) return
        this.refuses = Boolean(head.on)
        for (const p of [this.page, this.spare]) if (p) this.allow(p.sandbox)
        return this.on.onMode()
      case 'direct':
        if (!this.host) return
        this.direct = Boolean(head.on)
        return this.on.onMode()
      case 'compress':
        if (!this.host) return
        this.compress = Boolean(head.on)
        return this.on.onMode()
      case 'personal': return this.on.onPersonal(this.personal = head.sites as PersonalSite[])
      case 'now': return this.host ? undefined : this.unlogged.hearNow(head)
      case 'did': return this.answers.get(String(head.id))?.(head.code === null ? null : String(head.code))
      case 'held':
        if (this.on.onHeld) return this.on.onHeld(String(head.host))
        return this.on.onNotice(`Parts of the page stay empty for others, because you are signed in at ${head.host}. Under “People” you can let their pages load from there.`)
      case 'poke': return void this.session.sync?.().then(() => this.refresh()).catch(() => {})
      case 'draft': return this.draft(head)
      case 'here': return this.meet(head)
      case 'ask': return this.host ? this.on.onAsk(head.approval as Approval) : undefined
      case 'answered': return this.on.onAnswered(String(head.id))
      case 'notice': return this.on.onNotice(String(head.message))
      default:
        if (this.page && (!head.t.startsWith('ws-') || head.copy === this.page.sandbox.copy)) this.recorder?.hear(frame, this.page.sandbox.last)
        await this.page?.sandbox.take(frame)
        await this.solo?.sandbox.take(frame)
        return this.spare?.sandbox.take(frame)
    }
  }

  /** At the hoster's tab: a member's letters or poke, for this copy and everyone else's. */
  private live(from: PeerChannel, frame: Frame): void {
    this.host?.broadcast(frame.head, from)
    void this.hear(frame)
  }

  // ---- Who is here, where they point and what they look at. Only over the links, never in the log ----

  /** When each member was last heard of. */
  private readonly heard = new Map<string, number>()
  /** The addresses the page took on by itself: in each member's copy, and in this one. */
  private readonly addresses = new Map<string, string>()
  private address = ''
  /** Whose view this person's page scrolls along with. */
  following: string | null = null
  /** The sharing whose hoster this person began to follow by coming. */
  private greeted = 0
  /** False: the others do not see this person's pointer. */
  pointing = true

  isHere(device: string): boolean { return device === this.selfId || (this.link === 'open' && device === this.summary?.host) || this.heard.has(device) }

  private tellHere(head: Record<string, unknown>): void {
    const all: Head = { ...head, t: 'here' }
    if (this.host) this.host.broadcast({ ...all, by: this.selfId })
    else this.channel?.send(all)
  }

  private beat(): void {
    this.tellHere({ f: this.following, ...(this.isHost && this.ownViewport ? { vp: [this.ownViewport.w, this.ownViewport.h] } : {}) })
    for (const [device, at] of this.heard) if (Date.now() - at > GONE_MS) this.meet({ t: 'here', by: device, gone: true })
  }

  private nobodyHere(): void {
    this.heard.clear()
    this.addresses.clear()
    this.followMap.clear()
    this.filePickerBy = null
    this.on.onSpots([])
    this.on.onPresence()
  }

  private meet(head: Head): void {
    const by = String(head.by)
    if (by === this.selfId || !this.summary?.seats[by]) return
    if (head.gone) {
      this.heard.delete(by)
      this.addresses.delete(by)
      this.followMap.delete(by)
      if (this.filePickerBy === by) this.filePickerBy = null
      this.page?.sandbox.point(by, null)
      if (this.following === by) this.following = null
      return this.on.onPresence()
    }
    const known = this.heard.has(by)
    this.heard.set(by, Date.now())
    if ('f' in head) {
      const next = typeof head.f === 'string' ? head.f : null
      if (this.followMap.get(by) !== next) {
        this.followMap.set(by, next)
        this.on.onPresence()
      }
    }
    if (Array.isArray(head.vp) && by === this.summary?.host) {
      const [w, h] = head.vp.map(Number)
      if (w >= 100 && h >= 100 && (this.hostViewport?.w !== w || this.hostViewport?.h !== h)) {
        this.hostViewport = { w, h }
        this.on.onMode()
      }
    }
    if ('pf' in head && by === this.summary?.host) {
      this.filePickerBy = head.pf ? by : null
      this.on.onMode()
    }
    if (head.handoff === this.selfId && by === this.summary?.host) {
      this.on.onHandoff?.(by, String(head.hu ?? ''))
    }
    if (!known) this.on.onPresence()
    if (head.hi) {
      this.tellHere({ f: this.following, ...(this.isHost && this.ownViewport ? { vp: [this.ownViewport.w, this.ownViewport.h] } : {}) })
      this.tellAddress()
    }
    if (head.hand && this.host) this.on.onHand(by)
    if (head.gather && this.mayAct(by) && !this.solo) {
      this.follow(by)
      this.on.onGather(by)
    }
    if (head.want === this.selfId && !this.solo) this.page?.sandbox.where()
    if (!this.page || head.page !== this.page.head.id) return
    if (head.draw && !this.solo) {
      this.on.onDraw?.(by, head.draw as { id: string; pts: number[]; done?: boolean })
    }
    if (head.hl && !this.solo) {
      const hl = head.hl as { quote?: string; at?: Anchor | null; color?: string }
      if (hl.quote) {
        this.page.sandbox.highlight(hl.at ?? null, String(hl.color || '#0f5c6e'))
        this.on.onHighlight?.(by, String(hl.quote))
      }
    }
    if (typeof head.u === 'string') {
      this.addresses.set(by, head.u)
      this.level()
    }
    if (head.p !== undefined) {
      this.page.sandbox.point(by, head.p as Pointer | null)
      if (head.down && !this.solo) this.on.onTap(by, Boolean(head.ping))
    }
    if (head.v && this.following === by) this.page.sandbox.look(head.v as View, head.frame as number[] | undefined)
  }

  /** What this person's own copy says about them. */
  private showHere(sandbox: Sandbox, here: Here): void {
    if (this.solo || this.preparing || sandbox !== this.page?.sandbox || (here.p && !this.pointing)) return
    this.tellHere({ ...here, page: this.page.head.id })
  }

  setPointing(on: boolean): void {
    this.pointing = on
    if (!on && this.page) this.tellHere({ p: null, page: this.page.head.id })
  }

  /** Scrolls along with someone until this person scrolls by themselves; null stops it. */
  follow(device: string | null): void {
    this.following = device
    this.tellHere({ f: device, ...(device ? { want: device } : {}) })
    this.on.onPresence()
  }

  private tellAddress(): void { if (this.page && !this.solo && !this.preparing && this.address) this.tellHere({ u: this.address.slice(0, 4000), page: this.page.head.id }) }

  /**
   * Brings everyone to what this person has in view. Where copies went apart, as maps do, the page
   * opens again for all at the address this one has: that is told by true.
   */
  gather(): boolean {
    if (this.solo || !this.mayAct() || !this.page) return false
    this.following = null
    this.tellHere({ gather: true })
    this.on.onPresence()
    const again = Boolean(this.address) && ([...this.addresses.values()].some(u => apart(u, this.address)) || [...this.matches.values()].includes(false))
    if (again) this.open(this.address)
    return again
  }

  askForControl(): void { this.tellHere({ hand: true }) }

  // ---- Copies ----

  /** Takes the page from the others, to answer cookie boxes, sign in or find something before they see it. */
  prepare(): void {
    if (!this.host || !this.page || this.preparing) return
    this.setSolo(false)
    this.preparing = true
    this.recorder?.pause()
    this.on.onMode()
    this.host.send({ t: 'prepare', on: true, url: this.address || this.page.head.url })
  }

  /**
   * The page as the hoster got it ready is everyone's: their copies open it and repeat what was done on it,
   * as for someone who comes later. Nobody could repeat a password, so then it opens anew, signed in.
   */
  async showEveryone(): Promise<void> {
    const { page, host } = this
    if (!page || !host || !this.preparing) return
    await page.sandbox.finish()
    if (page !== this.page || !this.preparing) return
    if (page.sandbox.holdsSecret) return host.send({ t: 'prepare', on: false, url: this.address || page.head.url })
    this.preparing = false
    this.recorder?.release()
    host.send({ t: 'prepare', on: false })
    this.on.onMode()
    await this.enter(page.head)
    this.tellAddress()
  }

  /** The page's entry in the log. What was done on it follows. */
  private async enter({ id, url, by }: PageHead): Promise<void> {
    await this.write('page', { id, url, title: '', by })
    await this.refresh()
  }

  /** The copy this person looks at. */
  get shown(): Page | null { return this.solo ?? this.page }

  private show(head: PageHead, html: string, alone: boolean, mirror = false): void {
    if (alone) {
      if (!this.solo) return
      this.solo.sandbox.remove()
      this.solo = this.make(head, html, false)
      this.solo.sandbox.allow(true, Boolean(this.host))
      return this.on.onPage(this.solo.sandbox)
    }
    this.page?.sandbox.remove()
    this.spare?.sandbox.remove()
    this.spare = null
    this.behind = false
    this.catching = false
    this.addresses.clear()
    for (const device of this.matches.keys()) this.on.onMatch(device, null)
    this.matches.clear()
    this.address = ''
    this.held = this.held.filter(op => op.pageId === head.id)
    this.page = this.make(head, html, mirror)
    if (this.solo) this.on.onNotice(`The others went to ${new URL(head.url).host}. Turn off “Just me” to join them.`)
    this.page.sandbox.show(!this.solo)
    this.on.onSpots([])
    this.on.onPage(this.page.sandbox)
    if (!this.host && this.summary?.host && this.greeted !== this.summary.since) {
      this.greeted = this.summary.since
      this.following = this.summary.host
      this.on.onPresence()
    }
    const { sandbox } = this.page
    // Where the person followed is by now, once there is a page to scroll.
    void sandbox.sync().then(() => { if (sandbox === this.page?.sandbox && this.following) this.tellHere({ want: this.following }) })
    if (this.preparing) return this.on.onMode()
    if (!this.host && !mirror) {
      void this.settle(sandbox)
      void this.report(sandbox, false)
    }
    if (this.host && this.summary?.page?.id !== head.id) {
      void this.enter(head)
    } else void this.refresh()
  }

  /** The page here stays as it is and becomes this person's own; a fresh copy goes on with the others. */
  setSolo(on: boolean): void {
    if (on === Boolean(this.solo) || (on && (!this.page || this.preparing))) return
    if (on) {
      this.tellHere({ p: null, page: this.page!.head.id })
      const { head, html } = this.solo = this.page!
      this.spare?.sandbox.remove()
      this.spare = null
      this.behind = false
      this.send({ t: 'alone', on, copy: this.solo.sandbox.copy })
      this.solo.sandbox.allow(true, Boolean(this.host))
      this.page = this.make(head, html)
      this.page.sandbox.show(false)
      this.on.onPage(this.page.sandbox)
      void this.refresh()
    } else {
      this.solo!.sandbox.remove()
      this.solo = null
      this.send({ t: 'alone', on })
      this.page?.sandbox.show(true)
      if (this.page) this.on.onPage(this.page.sandbox)
    }
    this.on.onMode()
  }

  /** Opens this copy anew and repeats what the log has; the old one stays in view until then. What was taken off stays off. */
  catchUpNow(): void {
    if (!this.page || this.spare) return
    const { head, html } = this.page
    this.spare = this.make(head, html)
    this.spare.sandbox.show(false)
    this.spare.sandbox.hideAll(this.page.sandbox)
    this.on.onPage(this.spare.sandbox)
    void this.refresh()
    void this.replace(this.spare)
  }

  /** The fresh copy takes over once it has everything, and this person is not in the middle of something. */
  private async replace(spare: Page): Promise<void> {
    const began = Date.now()
    let took = 0
    for (;;) {
      const { age } = spare.sandbox
      const synced = await Promise.race([spare.sandbox.sync().then(() => true), new Promise<false>(r => setTimeout(r, SYNC_MS, false))])
      took ||= Date.now() - began
      if (this.spare !== spare || !this.page) return
      if (!synced) {
        // It does not open: the old one stays, and the person can try again.
        spare.sandbox.remove()
        this.spare = null
        this.behind = true
        return this.on.onMode()
      }
      // What it still lacks by then it cannot repeat, for example in a frame that no longer opens.
      const complete = age === spare.sandbox.age && spare.sandbox.covers(this.page.sandbox)
      if (!this.page.sandbox.busy && (complete || Date.now() - began > COVER_MS)) break
      await new Promise(r => setTimeout(r, 100))
    }
    const page = this.page
    const place = await Promise.race([page.sandbox.place(), new Promise<null>(r => setTimeout(r, 500, null))])
    if (this.spare !== spare || this.page !== page) return
    const { element } = page.sandbox
    const focused = (element.getRootNode() as Document | ShadowRoot).activeElement === element
    this.rested = Date.now() + Math.max(REST_MS, 2 * took)
    this.page = spare
    this.spare = null
    this.behind = false
    page.sandbox.remove()
    spare.sandbox.show(!this.solo)
    if (focused) spare.sandbox.element.focus({ preventScroll: true })
    if (place) spare.sandbox.restore(place)
    this.on.onMode()
  }

  // Two people act at the same moment: each sees their own action at once, and the other's a moment
  // later. The log then puts the two in one order for all. Where that is another than what happened,
  // the copy starts over out of sight and repeats everything in the log's order.
  private readonly wrong = new WeakSet<Sandbox>()
  private rested = 0
  private turning: ReturnType<typeof setTimeout> | null = null

  private straighten(sandbox: Sandbox): void {
    this.wrong.add(sandbox)
    this.turning ??= setTimeout(() => {
      this.turning = null
      const { page } = this
      if (!page || this.closed) return
      if (this.spare) return this.straighten(this.spare.sandbox)
      if (!this.wrong.has(page.sandbox)) return
      // Only this computer has the password that was typed here.
      if (!page.sandbox.holdsSecret) return this.catchUpNow()
      this.behind = true
      this.on.onMode()
    }, Math.max(SETTLE_MS, this.rested - Date.now()))
  }

  private make(head: PageHead, html: string, mirror = false): Page {
    const alone = (): boolean => page === this.solo
    const send = (h: Head, body?: Uint8Array): void => {
      // Pages open with what the hoster's copy stored.
      if (h.t === 'storage' && !this.host) return
      // What a page of one's own writes down stays its own.
      if (!alone()) {
        this.recorder?.ask(sandbox.copy, h, body)
        this.send(h, body)
      } else if (h.t !== 'cookie' && h.t !== 'storage') this.send({ ...h, alone: true }, body)
    }
    const sandbox: Sandbox = new Sandbox(head, html, this.downloads, { send }, {
      onOp: op => { if (!alone() && !mirror) this.act(op) },
      onDraft: op => { if (!alone() && !this.preparing && !mirror) this.typing(op) },
      onOpen: (to, body) => {
        if (alone()) return body || (to.method ?? 'GET') !== 'GET' ? this.on.onNotice('Nothing was submitted: “Just me” is on.') : this.send({ t: 'open', url: to.url, alone: true })
        if (sandbox !== this.page?.sandbox) return
        // Every copy's own timers and redirects fire; the hoster's copy speaks for all.
        if (to.auto ? !this.host : !this.mayAct()) return
        this.send({ t: 'open', url: to.url, method: to.method, type: to.type, op: to.op, ...(to.newTab ? { newTab: true } : {}) }, body)
      },
      onMoved: at => {
        if (sandbox === this.page?.sandbox) {
          if (at.url !== this.address) {
            this.address = at.url
            this.tellAddress()
            this.level()
          }
          if (this.host && at.title) this.host.send({ t: 'tab-title', pageId: head.id, title: at.title })
        }
        if (sandbox === this.shown?.sandbox) {
          this.docNav = { back: Boolean(at.back), forward: Boolean(at.forward) }
          this.on.onMoved(at)
          this.on.onMode()
        }
      },
      onDisorder: () => { if (!alone() && !this.preparing && !mirror) this.straighten(sandbox) },
      onMissed: () => {
        if (sandbox !== this.page?.sandbox || this.behind || this.preparing || mirror) return
        this.behind = true
        this.on.onMode()
      },
      onLost: () => {
        if (alone()) return this.setSolo(false)
        if (Date.now() - this.lastReload < RELOAD_EVERY_MS) return
        this.lastReload = Date.now()
        this.catchUpNow()
      },
      onNotice: message => this.on.onNotice(message),
      onHere: here => this.showHere(sandbox, here),
      onSpots: spots => { if (!this.solo && sandbox === this.page?.sandbox) this.on.onSpots(spots) },
      onStrayed: () => { if (this.following && !this.solo && sandbox === this.page?.sandbox) this.follow(null) },
      onLook: look => { if (this.mayAct() && sandbox === this.shown?.sandbox) this.on.onLook?.(look) },
      onPicking: box => { if (sandbox === this.page?.sandbox) this.on.onPicking(box) },
      onRefused: label => { if (sandbox === this.page?.sandbox) this.on.onRefused(label) },
      onPicked: ({ selector, label, mode }) => { if (sandbox === this.page?.sandbox && !this.solo) this.hide(selector, label, true, mode) },
      onClipped: card => {
        if (sandbox === this.page?.sandbox && !this.solo) {
          void this.addBoardCard(card).then(ok => {
            if (ok) this.on.onNotice(`Clipped “${card.title.slice(0, 48)}” to the Synthesis Board.`)
          })
        }
      },
      onGuardConfirm: req => {
        if (sandbox === this.shown?.sandbox) this.on.onGuardConfirm?.(req)
      },
      onSelected: sel => { if (sandbox === this.page?.sandbox && !this.solo) this.on.onSelected?.(sel) },
      onFilePicking: on => {
        if (this.isHost && sandbox === this.page?.sandbox) this.tellHere({ pf: on })
      },
      onMirrorInput: input => {
        if (!mirror || alone()) return
        if (this.directExtSessionId) {
          const type = String(input.kind ?? input.type ?? 'click')
          this.on.onExtensionHostInput?.(this.directExtSessionId, { ...input, type })
          return
        }
        if (this.mayAct()) this.send({ t: 'mirror-input', input })
      },
    }, false, mirror)
    this.allow(sandbox)
    if (this.summary?.lenses?.length) sandbox.setLenses(this.summary.lenses)
    if (this.pendingHighlight && (head.url === this.pendingHighlight.url || head.url.startsWith(this.pendingHighlight.url.split('#')[0]!))) {
      const targetAnchor = this.pendingHighlight.anchor
      this.pendingHighlight = null
      sandbox.highlight(targetAnchor, '#0f5c6e')
    }
    if (this.muted) sandbox.setMuted(true)
    if (this.spotlight) sandbox.setSpotlight(true)
    const page: Page = { sandbox, head, html, seq: 0 }
    return page
  }

  private showNothing(): void {
    for (const p of [this.page, this.spare, this.solo]) p?.sandbox.remove()
    this.page = this.spare = this.solo = null
    this.behind = false
    this.preparing = false
    this.following = null
    this.nav = { tabs: [], canBack: false, canForward: false }
    this.soloNav = { canBack: false, canForward: false }
    this.docNav = { back: false, forward: false }
    this.on.onMode()
  }

  // ---- Acting ----

  /** The last action on its way to the log. */
  private acting: Promise<unknown> = Promise.resolve()

  private act(op: PageOp): void {
    if (this.preparing) return void this.held.push(op)
    if (!this.mayAct()) return this.on.onNotice(refusal('seat_required'))
    if (op.pageId !== this.page?.head.id) return
    if (this.summary?.page?.id !== op.pageId) return void this.held.push(op)
    const { sandbox } = this.page
    this.acting = this.write('op', { ...op }).then(ok => { if (!ok) this.straighten(sandbox) })
  }

  /** Where the address bar leads: everyone, or only this person. */
  open(url: string): void { this.send(this.solo ? { t: 'open', url, alone: true } : { t: 'open', url, op: newId() }) }
  reload(): void { if (this.shown) this.open(this.solo ? this.solo.head.url : this.preparing ? this.address || this.page!.head.url : this.summary?.page?.url ?? this.page!.head.url) }
  travel(by: number): void {
    if (!this.shown) return
    const inDoc = by < 0 ? this.docNav.back : this.docNav.forward
    if (inDoc) {
      const op: PageOp = { opId: newId(), pageId: this.shown.head.id, kind: 'back', text: String(by) }
      if (this.solo || this.preparing) this.shown.sandbox.perform([op])
      else this.act(op)
      return
    }
    this.send({ t: 'travel', by, ...(this.solo ? { alone: true } : {}) })
  }

  // ---- Letters before the pause: straight over the links, never in the log ----

  private waiting: PageOp | null = null
  private timer: ReturnType<typeof setTimeout> | null = null
  private named = ''
  private readonly places = new Map<string, PageOp>()

  private typing(op: PageOp & { from?: number }): void {
    if (!this.mayAct()) return
    if (op.kind === 'drag' || op.kind === 'wheel') {
      const { opId, path, from, at, frame, pageId, px, x, y, mods } = op
      return this.tellAll({ t: 'draft', o: opId, d: path, n: from, ...(at && !from ? { at, frame, pageId, px, ...(op.kind === 'wheel' ? { w: { x, y, mods } } : {}) } : {}) })
    }
    this.waiting = op
    this.timer ??= setTimeout(() => {
      this.timer = null
      const { opId, pos, cut, text, at, frame, pageId, base, seen } = this.waiting!
      // Where is said once; after that, only what changed.
      const first = this.named !== opId
      this.named = opId
      this.tellAll({ t: 'draft', o: opId, p: pos, c: cut, s: text, ...(first ? { at, frame, pageId, b: base, l: seen } : {}) })
    }, DRAFT_MS)
  }

  private draft(head: Head): void {
    const opId = String(head.o)
    if (head.at) {
      this.places.set(opId, { opId, kind: head.w ? 'wheel' : head.d ? 'drag' : 'text', ...(head.w as Pick<PageOp, 'x' | 'y' | 'mods'> | undefined), px: head.px === 'corner' || head.px === 'middle' ? head.px : undefined, ...(head.b === undefined ? {} : { base: String(head.b).slice(0, 500) }), seen: Number(head.l) || 0, at: head.at as PageOp['at'], frame: head.frame as number[] | undefined, pageId: String(head.pageId) })
      if (this.places.size > 50) this.places.delete(this.places.keys().next().value!)
    }
    const place = this.places.get(opId)
    if (!place || place.pageId !== this.page?.head.id) return
    if (place.kind === 'drag' || place.kind === 'wheel') this.page.sandbox.draft({ ...place, path: head.d as number[], from: Number(head.n) } as PageOp)
    else this.page.sandbox.draft({ ...place, pos: Number(head.p), cut: Number(head.c), text: String(head.s) })
  }

  close(): void {
    this.closed = true
    this.linking = null
    this.off()
    if (this.timer) clearTimeout(this.timer)
    if (this.turning) clearTimeout(this.turning)
    this.mesh.close()
    this.channel?.close()
    this.stopHosting()
    this.unlogged.close()
  }
}
