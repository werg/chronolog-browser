// SPDX-License-Identifier: MIT
// One member's part in a shared browser. The room's log says who hosts, who may act, which page is
// open and what everyone did on it; the direct link to the hoster's tab brings the page itself.
import { HostLink } from './companion.js'
import { acceptChannels, openChannel, type PeerChannel, type PeerLinks } from './peers.js'
import { LiveLedger, type Signals } from './ledger.js'
import { Recorder, type ContentStore } from './recorder.js'
import { Recording, type History } from './recording.js'
import { Downloads, Sandbox, unpack } from './sandbox.js'
import type { Approval, ApprovalDecision, BrowserSummary, PageHead, PageOp, PageRecord } from '../types.js'
import type { Frame, Head } from '../shared/wire.js'

/** The part of a Chronolog session the view needs; `LogApplicationSession` and page sessions fit. */
export interface RoomSession {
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

export interface RoomHandlers {
  onSummary(summary: BrowserSummary): void
  onLink(state: LinkState): void
  onPage(sandbox: Sandbox): void
  onMoved(at: { url: string; title: string }): void
  onOpening(url: string): void
  onAsk(approval: Approval): void
  onAnswered(id: string): void
  onNotice(message: string): void
  onHostEnded(reason: string): void
  /** Sites where the hoster is signed in, for the hoster to see. */
  onPersonal(sites: PersonalSite[]): void
  /** `room.solo` or `room.behind` changed. */
  onMode(): void
  /** Leftover overlays on the hoster's copy. */
  onLook?(look: { leftovers: Array<{ selector: string; text: string }>; scrollLocked: boolean; contentHidden: boolean }): void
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
/** Entries made at the same time may still change places: look this far back. */
const REORDER = 200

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
  private stopAccepting: (() => void) | null = null
  private readonly off: () => void
  private closed = false
  private refreshing = false
  private awaiting: Array<{ resolve: () => void; reject: (err: unknown) => void }> = []
  private incoming: Promise<unknown> = Promise.resolve()
  private lastReload = 0
  private linking: string | null = null
  /** Actions made before this device's log knew their page. */
  private held: PageOp[] = []

  constructor(
    private readonly session: RoomSession,
    private readonly topic: string,
    private readonly links: PeerLinks | null,
    private readonly on: RoomHandlers,
  ) {
    this.unlogged = new LiveLedger(session.publicKeyHex, topic, session.signals?.send ? (session.signals as Signals) : undefined, device => session.isWriter?.(device) ?? false, () => void this.refresh(false).catch(() => {}))
    this.unlogged.tell = head => this.host?.broadcast(head)
    const off = session.onChange(() => void this.refresh().catch(() => {}))
    const leave = (): void => {
      this.unlogged.finish()
      void this.recorder?.close()
    }
    addEventListener('pagehide', leave)
    this.off = () => {
      off()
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
    if (this.host) return this.unlogged.write(this.session.publicKeyHex, command, input)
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
    this.follow()
    await this.catchUp()
    for (const p of [this.page, this.spare]) p?.sandbox.allow(this.mayAct(), Boolean(this.host))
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
  }

  get isHost(): boolean { return this.summary?.host === this.session.publicKeyHex }
  mayAct(device = this.session.publicKeyHex): boolean { return device === this.summary?.host || this.summary?.seats[device]?.role === 'controller' }
  get isMember(): boolean { return this.isHost || Boolean(this.summary?.seats[this.session.publicKeyHex]) }

  // ---- The link to the hoster ----

  /** Keeps this tab linked to whoever hosts now. */
  private follow(): void {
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
          if (frame.head.t === 'welcome') heard = true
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
        this.setSolo(false)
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
    this.follow()
    return true
  }

  async startHosting({ url, code, newcomers, label, record }: { url: string; code: string; newcomers: 'controller' | 'viewer'; label: string; record: boolean }): Promise<void> {
    const host = await HostLink.connect(url, code, this.session.publicKeyHex, {
      onFrame: frame => { this.incoming = this.incoming.then(() => this.hear(frame)).catch(() => {}) },
      onLive: (from, frame) => this.live(from, frame),
      mayAct: device => this.mayAct(device),
      isMember: device => Boolean(this.summary?.seats[device]),
      onDo: (device, { id, command, input }) => {
        const mine = ['join', 'op'].includes(String(command)) ? this.unlogged.write(device, String(command), (input ?? {}) as Record<string, unknown>) : 'browser:host_only'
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
      const code = await this.writeLog('host', { session, since, takeOver: true, newcomers, label })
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

  load(record: PageRecord): Promise<Recording> { return Recording.load(record, this.topic, options => this.session.history!(options), this.session.content!) }

  /** Whether the others' copies may read at a site by themselves, with this hoster's account. */
  lend(site: string, open: boolean): void { this.host?.send({ t: 'lend', site, open }) }

  decide(id: string, decision: ApprovalDecision): void { this.host?.send({ t: 'decide', id, decision }) }

  /** Hide a leftover overlay on every copy. Only the hoster may do this. */
  hide(selector: string): void { if (this.isHost) this.host?.send({ t: 'hide', selector }) }

  // ---- Frames ----

  private async hear(frame: Frame): Promise<void> {
    const { head, body } = frame
    switch (head.t) {
      case 'blob': return this.downloads.add(frame)
      case 'page':
        if (!head.alone) this.recorder?.open(head.page as PageHead, body, Boolean(head.gz))
        return this.show(head.page as PageHead, new TextDecoder().decode(await unpack(body, Boolean(head.gz))), Boolean(head.alone))
      case 'opening': return this.solo ? undefined : this.on.onOpening(String(head.url))
      case 'personal': return this.on.onPersonal(this.personal = head.sites as PersonalSite[])
      case 'now': return this.host ? undefined : this.unlogged.hearNow(head)
      case 'did': return this.answers.get(String(head.id))?.(head.code === null ? null : String(head.code))
      case 'held': return this.on.onNotice(`Parts of the page stay empty for others, because you are signed in at ${head.host}. Under “People” you can let their pages load from there.`)
      case 'poke': return void this.session.sync?.().then(() => this.refresh()).catch(() => {})
      case 'draft': return this.draft(head)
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

  // ---- Copies ----

  /** The copy this person looks at. */
  get shown(): Page | null { return this.solo ?? this.page }

  private show(head: PageHead, html: string, alone: boolean): void {
    if (alone) {
      if (!this.solo) return
      this.solo.sandbox.remove()
      this.solo = this.make(head, html)
      this.solo.sandbox.allow(true, Boolean(this.host))
      return this.on.onPage(this.solo.sandbox)
    }
    this.page?.sandbox.remove()
    this.spare?.sandbox.remove()
    this.spare = null
    this.behind = false
    this.page = this.make(head, html)
    if (this.solo) this.on.onNotice(`The others went to ${new URL(head.url).host}. Turn off “Just me” to join them.`)
    this.page.sandbox.show(!this.solo)
    this.on.onPage(this.page.sandbox)
    if (this.host && this.summary?.page?.id !== head.id) {
      void this.write('page', { id: head.id, url: head.url, title: '', by: head.by }).then(() => this.refresh())
    } else void this.refresh()
  }

  /** The page here stays as it is and becomes this person's own; a fresh copy goes on with the others. */
  setSolo(on: boolean): void {
    if (on === Boolean(this.solo) || (on && !this.page)) return
    if (on) {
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

  /** Opens this copy anew and repeats what the log has; the old one stays in view until then. */
  catchUpNow(): void {
    if (!this.page || this.spare) return
    const { head, html } = this.page
    this.spare = this.make(head, html)
    this.spare.sandbox.show(false)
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

  private make(head: PageHead, html: string): Page {
    const alone = (): boolean => page === this.solo
    const send = (h: Head, body?: Uint8Array): void => {
      // What a page of one's own writes down stays its own.
      if (!alone()) {
        this.recorder?.ask(sandbox.copy, h, body)
        this.send(h, body)
      } else if (h.t !== 'cookie') this.send({ ...h, alone: true }, body)
    }
    const sandbox: Sandbox = new Sandbox(head, html, this.downloads, { send }, {
      onOp: op => { if (!alone()) this.act(op) },
      onDraft: op => { if (!alone()) this.typing(op) },
      onOpen: (to, body) => {
        if (alone()) return body || (to.method ?? 'GET') !== 'GET' ? this.on.onNotice('Nothing was submitted: “Just me” is on.') : this.send({ t: 'open', url: to.url, alone: true })
        if (sandbox !== this.page?.sandbox) return
        // Every copy's own timers and redirects fire; the hoster's copy speaks for all.
        if (to.auto ? !this.host : !this.mayAct()) return
        this.send({ t: 'open', url: to.url, method: to.method, type: to.type, op: to.op }, body)
      },
      onMoved: at => { if (sandbox === this.shown?.sandbox) this.on.onMoved(at) },
      onDisorder: () => { if (!alone()) this.straighten(sandbox) },
      onMissed: () => {
        if (sandbox !== this.page?.sandbox || this.behind) return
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
      onLook: look => { if (this.host && sandbox === this.shown?.sandbox) this.on.onLook?.(look) },
    })
    sandbox.allow(this.mayAct(), Boolean(this.host))
    const page: Page = { sandbox, head, html, seq: 0 }
    return page
  }

  private showNothing(): void {
    for (const p of [this.page, this.spare, this.solo]) p?.sandbox.remove()
    this.page = this.spare = this.solo = null
    this.behind = false
    this.on.onMode()
  }

  // ---- Acting ----

  /** The last action on its way to the log. */
  private acting: Promise<unknown> = Promise.resolve()

  private act(op: PageOp): void {
    if (!this.mayAct()) return this.on.onNotice(refusal('seat_required'))
    if (op.pageId !== this.page?.head.id) return
    if (this.summary?.page?.id !== op.pageId) return void this.held.push(op)
    const { sandbox } = this.page
    this.acting = this.write('op', { ...op }).then(ok => { if (!ok) this.straighten(sandbox) })
  }

  /** Where the address bar leads: everyone, or only this person. */
  open(url: string): void { this.send(this.solo ? { t: 'open', url, alone: true } : { t: 'open', url, op: newId() }) }
  reload(): void { if (this.shown) this.open(this.solo ? this.solo.head.url : this.summary?.page?.url ?? this.page!.head.url) }
  travel(by: number): void {
    if (!this.shown) return
    const op: PageOp = { opId: newId(), pageId: this.shown.head.id, kind: 'back', text: String(by) }
    if (this.solo) this.solo.sandbox.perform([op])
    else this.act(op)
  }

  // ---- Letters before the pause: straight over the links, never in the log ----

  private waiting: PageOp | null = null
  private timer: ReturnType<typeof setTimeout> | null = null
  private named = ''
  private readonly places = new Map<string, PageOp>()

  private typing(op: PageOp & { from?: number }): void {
    if (!this.mayAct()) return
    if (op.kind === 'drag') {
      const { opId, path, from, at, frame, pageId, px } = op
      return this.tellAll({ t: 'draft', o: opId, d: path, n: from, ...(at ? { at, frame, pageId, px } : {}) })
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
      this.places.set(opId, { opId, kind: head.d ? 'drag' : 'text', px: Boolean(head.px), ...(head.b === undefined ? {} : { base: String(head.b).slice(0, 500) }), seen: Number(head.l) || 0, at: head.at as PageOp['at'], frame: head.frame as number[] | undefined, pageId: String(head.pageId) })
      if (this.places.size > 50) this.places.delete(this.places.keys().next().value!)
    }
    const place = this.places.get(opId)
    if (!place || place.pageId !== this.page?.head.id) return
    if (place.kind === 'drag') this.page.sandbox.draft({ ...place, path: head.d as number[], from: Number(head.n) } as PageOp)
    else this.page.sandbox.draft({ ...place, pos: Number(head.p), cut: Number(head.c), text: String(head.s) })
  }

  close(): void {
    this.closed = true
    this.linking = null
    this.off()
    if (this.timer) clearTimeout(this.timer)
    if (this.turning) clearTimeout(this.turning)
    this.channel?.close()
    this.stopHosting()
    this.unlogged.close()
  }
}
