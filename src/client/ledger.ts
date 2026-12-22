// SPDX-License-Identifier: MIT
// Where a room's shared browser writes down what happens. Recorded: the room's log. Not recorded: the
// hoster's tab folds the same entries with the same rules, in memory, and passes the result on over
// the direct links. Nobody but the tabs taking part ever has it; the room only hears that someone
// is sharing, by a live signal that Chronolog does not store.
import reducer from 'cb:reducer'
import type { BrowserSummary, PageOp, SeatRole } from '../types.js'
import type { Head } from '../shared/wire.js'

/** The live signals of a Chronolog session. */
export interface Signals {
  readonly available?: boolean
  readonly session?: string
  send(topic: string, payload: unknown): Promise<unknown>
  subscribe(options: { topics: string[]; signal?: AbortSignal }): AsyncIterable<{ readonly authorId: string; readonly payload: unknown }>
}

const TELL_EVERY_MS = 8_000
const FORGOTTEN_MS = 30_000

interface Sharing { host: string; session: string | null; since: number; newcomers: SeatRole; label: string; heardAt: number }

export class LiveLedger {
  /** What the hoster's tab knows. */
  private state: unknown = null
  private hosting = false
  /** What a member's tab was told. */
  private told: { summary: BrowserSummary; ops: PageOp[] } | null = null
  private sharing: Sharing | null = null
  private readonly stop = new AbortController()
  private beat: ReturnType<typeof setInterval>
  /** To the members' tabs. */
  tell: (head: Head) => void = () => {}

  constructor(private readonly me: string, private readonly topic: string, private readonly signals: Signals | undefined, private readonly isWriter: (device: string) => boolean, private readonly changed: () => void) {
    this.beat = setInterval(() => {
      if (this.hosting) this.announce()
      else if (this.sharing && !this.told && Date.now() - this.sharing.heardAt > FORGOTTEN_MS) this.end(this.sharing.host)
    }, TELL_EVERY_MS)
    if (this.available) void this.listen()
  }

  get available(): boolean { return Boolean(this.signals && this.signals.available !== false) }

  private say(payload: unknown): void { void this.signals?.send(this.topic, payload).catch(() => {}) }

  private async listen(): Promise<void> {
    while (!this.stop.signal.aborted) {
      try {
        const heard = this.signals!.subscribe({ topics: [this.topic], signal: this.stop.signal })
        this.say({ t: 'who' })
        for await (const { authorId, payload } of heard) if (authorId !== this.me && this.isWriter(authorId)) this.hear(authorId, payload as Record<string, unknown>)
      } catch { /* the stream broke off */ }
      await new Promise(r => setTimeout(r, 1000))
    }
  }

  private hear(from: string, m: Record<string, unknown>): void {
    if (m?.t === 'who') return void (this.hosting && this.announce())
    if (m?.t === 'over') return this.end(from)
    if (m?.t !== 'sharing') return
    const since = Number(m.since) || 0
    // Whoever began last shares; the same rule everywhere.
    const now = this.sharing
    if (now && now.host !== from && (since < now.since || (since === now.since && from < now.host))) return
    const same = now?.host === from && now.since === since
    this.sharing = { host: from, session: typeof m.session === 'string' ? m.session.slice(0, 200) : null, since, newcomers: m.newcomers === 'viewer' ? 'viewer' : 'controller', label: String(m.label ?? '').slice(0, 80), heardAt: Date.now() }
    if (same) return
    this.hosting = false
    this.told = null
    this.changed()
  }

  private announce(): void {
    const { session, since, newcomers, label } = this.sharing!
    this.say({ t: 'sharing', session, since, newcomers, label })
  }

  private end(host: string): void {
    if (this.sharing?.host !== host) return
    this.sharing = null
    this.told = null
    this.state = null
    this.hosting = false
    this.changed()
  }

  /** Null while nobody shares this way. */
  get summary(): BrowserSummary | null {
    if (!this.sharing) return null
    const { host, session, since, newcomers, label } = this.sharing
    if (this.hosting) return { ...(reducer.query(this.state, {}) as BrowserSummary), live: true }
    if (this.told) return { ...this.told.summary, live: true }
    return { host, hostSession: session, since, newcomers, page: null, seats: { [host]: { role: 'controller', label, atMs: since } }, opSeq: 0, live: true }
  }

  ops(pageId: string, after: number): PageOp[] {
    if (this.hosting) return reducer.query(this.state, { query: 'ops', arguments: { pageId, after } }) as PageOp[]
    return (this.told?.ops ?? []).filter(o => o.pageId === pageId && (o.seq ?? 0) > after)
  }

  // ---- The hoster's tab ----

  host(input: { session: string | null; newcomers: SeatRole; label: string }, since: number): void {
    this.hosting = true
    this.told = null
    this.state = null
    this.sharing = { host: this.me, since, heardAt: 0, ...input }
    this.write(this.me, 'host', { ...input }, since)
    this.announce()
  }

  /** An entry by a member; returns why not, or null. */
  write(author: string, command: string, input: Record<string, unknown>, atMs = Date.now()): string | null {
    if (!this.hosting) return 'browser:not_sharing'
    if (author !== this.me && !this.isWriter(author)) return 'browser:seat_required'
    const before = Number((reducer.query(this.state, {}) as BrowserSummary).opSeq)
    // As from the log: plain data, and nobody else holds on to it.
    const done = reducer.reduce(this.state, { author, authorTimestampMs: atMs, payload: { ...JSON.parse(JSON.stringify(input)), cmd: command } })
    if (!done.ok) return done.code ?? 'refused'
    this.state = done.state
    const { summary } = this
    this.tell({ t: 'now', summary, ops: summary!.page ? this.ops(summary!.page.id, before) : [] })
    this.changed()
    return null
  }

  /** Everything, for someone who just came. */
  get whole(): Head {
    const { summary } = this
    return { t: 'now', summary, ops: summary?.page ? this.ops(summary.page.id, 0) : [], whole: true }
  }

  finish(): void {
    if (!this.hosting) return
    this.say({ t: 'over' })
    this.end(this.me)
  }

  // ---- A member's tab ----

  /** From the hoster's tab, over the link to it. */
  hearNow(head: Head): void {
    if (this.hosting || !this.sharing) return
    const summary = head.summary as BrowserSummary
    if (summary?.host !== this.sharing.host) return
    const ops = head.ops as PageOp[]
    const keep = !head.whole && this.told?.summary.page?.id === summary.page?.id ? this.told?.ops ?? [] : []
    this.told = { summary, ops: [...keep, ...ops] }
    this.sharing.heardAt = Date.now()
    this.changed()
  }

  /** The link broke: what was told no longer holds. */
  lost(): void {
    if (!this.told) return
    this.told = null
    if (this.sharing) this.sharing.heardAt = Date.now()
    this.changed()
  }

  close(): void {
    this.finish()
    this.stop.abort()
    clearInterval(this.beat)
  }
}
