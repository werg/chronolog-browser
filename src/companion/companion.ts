// SPDX-License-Identifier: MIT
// The program behind a shared page. It opens documents and passes on the requests of every copy of
// them. What the site sent the hoster's copy is kept, for those who come later and repeat what
// happened. It talks only to the hoster's tab.
import { randomBytes, randomInt } from 'node:crypto'
import { EventEmitter } from 'node:events'
import WebSocket from 'ws'
import type { ApprovalDecision, Hide, PageHead } from '../types.js'
import { encodeFrame, type Frame, type Head } from '../shared/wire.js'
import { Kept, isSelector } from './kept.js'
import { RewriteService } from '../rewriter/rewrite-service.js'
import { digest, questionOf } from '../shared/requests.js'
import { Fetcher, type FetcherOptions, type SiteResponse } from './fetcher.js'
import { pack, Site, type AssetKind, type Blob_ } from './site.js'

const MAX_RECORDED_BYTES = 256 * 1024 * 1024
/** Copies that ask for the same thing within this time of each other share the answer. */
const TOGETHER_MS = 3_000
/** How long another copy's request waits for the one of the person who acted. */
const AUTHOR_MS = 60_000
/** The same, for what the page submits by itself. */
const SPEAKER_MS = 10_000
const TWIN_MS = 10_000
const MAX_SOCKETS = 256
const MAX_SOCKET_LOG = 5_000

interface Answer { response: Promise<SiteResponse>; atMs: number; /** Of what was submitted. */ sign: string; /** Copies that have it. */ given: Set<string>; /** Server-sent events so far. */ live?: Live }
interface Live { parts: Uint8Array[]; done: boolean; more: Set<() => void> }
interface Record_ {
  /** What the hoster's copy got, in order; for submissions, what everyone got. */
  answers: Answer[]
  recent: Answer | null
  /** Waiting for whoever submits. */
  wanted: Set<(a: Answer) => void>
}
interface User { peer: string; copy: number; key: string; /** "Just me": listens, and never speaks for others. */ alone: boolean }
interface Socket {
  ws: WebSocket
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
  queue: Array<() => void>
}
interface OpenPage {
  /** What the hoster's own copy asked for, and who waits to be let along. */
  asked: Set<string>
  waiting: Set<() => void>
  /** Origins of the documents on the page. */
  origins: Set<string>
  head: PageHead; html: Blob_; blobs: Blob_[]; records: Map<string, Record_>; sockets: Set<Socket>; bytes: number
  /** Connections of these carry actions. */
  acted: Set<string>
  /** When something was last submitted: older answers no longer count as current. */
  changedAt: number
  over: boolean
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
}

const str = (v: unknown, max = 8192): string => (typeof v === 'string' ? v.slice(0, max) : '')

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
  /** The pages of members who browse by themselves for now. */
  private readonly alone = new Map<string, OpenPage>()
  /** Which blobs each member's tab already has. */
  private readonly members = new Map<string, Set<string>>()

  constructor(private readonly options: CompanionOptions) {
    super()
    this.kept = new Kept(options.keepIn ?? null)
    this.fetcher = new Fetcher(options)
    this.rewriter = new RewriteService(4, Boolean(options.readable))
    this.site = new Site(this.fetcher, this.rewriter, Boolean(options.readable))
    this.fetcher.on('ask', approval => this.send('', { t: 'ask', approval }))
    this.fetcher.on('answered', id => this.send('', { t: 'answered', id }))
  }

  /** `peer` is '' for the hoster's own tab. */
  private send(peer: string, head: Head, body?: Uint8Array): void {
    this.emit('frame', encodeFrame({ ...head, peer }, body))
  }

  private give(peer: string, blobs: Iterable<Blob_>): void {
    const has = this.members.get(peer)
    if (!has) return
    for (const { hash, type, gz, bytes } of blobs) {
      if (has.has(hash)) continue
      has.add(hash)
      this.send(peer, { t: 'blob', hash, type, gz }, bytes)
    }
  }

  private show(peer: string): void {
    if (peer && this.preparing) return this.send(peer, { t: 'preparing' })
    if (!this.page) return
    const { head, html, blobs } = this.page
    this.give(peer, blobs)
    this.send(peer, { t: 'page', page: head, gz: html.gz, preparing: this.preparing }, html.bytes)
    this.tellHides(peer)
  }

  /** Sharing ended. Whoever shares next, also the same person, has the page alone first. */
  stopped(): void { this.fetcher.hoster = '' }

  /** The hoster's tab connected, or connected again. */
  attach(hoster: string): void {
    if (this.fetcher.hoster !== hoster) {
      this.preparing = true
      this.showing = false
      const old = this.page
      this.page = null
      this.release(old)
    }
    this.fetcher.hoster = hoster
    this.members.clear()
    this.leaveAll()
    this.tellPersonal()
    if (!this.page) void this.open({ url: this.options.url }).catch(() => {})
  }

  async open({ url, method = 'GET', headers = {}, body = null, op = null, author = '', from }: {
    url: string; method?: string; headers?: Record<string, string>; body?: Uint8Array | null; op?: string | null; author?: string; from?: string
  }): Promise<void> {
    const turn = ++this.opening
    if (this.preparing) this.send('', { t: 'opening', url })
    else this.broadcast({ t: 'opening', url })
    const made = await this.site.document({ url, method, headers, body, op, author, from: from ?? this.page?.head.url ?? url, navigation: true })
    if (turn !== this.opening) return
    if (this.showing) this.preparing = this.showing = false
    const old = this.page
    this.page = this.fresh(made, author)
    this.release(old)
    for (const peer of this.members.keys()) this.show(peer)
    this.emit('opened', this.page.head.url)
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

  /** Takes something off the page for everyone, or puts it back. */
  private hide(selector: string, label: string, by: string, off: boolean): void {
    const { page } = this
    if (!page || !isSelector(selector)) return
    const { origin } = new URL(page.head.url)
    page.hides = page.hides.filter(h => h.selector !== selector)
    this.keep(() => {
      if (!off) this.kept.putBack(origin, selector)
      // A mere position would hit something else on the site's next page.
      else if (!/nth-of-type/.test(selector)) this.kept.take(origin, { selector, label, by })
      else if (page.hides.length < 20) page.hides.push({ selector, label, by })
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

  private fresh(made: Awaited<ReturnType<Site['document']>>, by: string): OpenPage {
    const head: PageHead = { ...made.head, id: randomBytes(9).toString('base64url'), by, seed: randomInt(1, 2 ** 31), now: Date.now() }
    return {
      asked: new Set(), waiting: new Set(), origins: new Set([new URL(head.url).origin]), head, html: pack(made.html, 'text/html'), blobs: made.blobs,
      records: new Map(), sockets: new Set(), bytes: 0, acted: new Set(), changedAt: 0, over: false, frames: new Map(), hides: [],
    }
  }

  /** Ends what a page left running once nobody has it open. */
  private release(page: OpenPage | null | undefined): void {
    if (!page || page === this.page || [...this.alone.values()].includes(page)) return
    page.over = true
    for (const { ws } of page.sockets) ws.terminate()
  }

  private leave(peer: string): void {
    const page = this.alone.get(peer)
    this.alone.delete(peer)
    this.release(page)
  }
  private leaveAll(): void { for (const peer of [...this.alone.keys()]) this.leave(peer) }

  /** One member goes somewhere by themselves. Only ever a look: nothing is submitted. */
  private async openAlone(peer: string, author: string, url: string): Promise<void> {
    const was = this.alone.get(peer)
    if (!was) return
    if (peer && this.fetcher.isClosed(url)) this.tellHeld(url)
    const made = await this.site.document({ url, method: 'GET', headers: {}, body: null, from: was.head.url, navigation: true, guest: Boolean(peer) })
    // Back with the others, or elsewhere, by now.
    if (this.alone.get(peer) !== was) return
    const page = this.fresh(made, author)
    this.alone.set(peer, page)
    this.release(was)
    this.give(peer, page.blobs)
    this.send(peer, { t: 'page', page: page.head, gz: page.html.gz, alone: true }, page.html.bytes)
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
  private async hosterAlso(page: OpenPage, peer: string, url: string, alone: boolean): Promise<boolean> {
    if (!peer) {
      if (!alone) page.asked.add(url)
      for (const go of [...page.waiting]) go()
      return true
    }
    if (!this.fetcher.isClosed(url) || page.asked.has(url)) return true
    const ok = await new Promise<boolean>(resolve => {
      const end = (is: boolean): void => { clearTimeout(timer); page.waiting.delete(look); resolve(is) }
      const look = (): void => { if (page.asked.has(url) || !this.fetcher.isClosed(url)) end(true) }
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
          }
          this.members.set(peer, new Set(Array.isArray(head.has) ? head.has.slice(0, 20_000).map(h => str(h, 64)) : []))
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
          return await this.open({
            url, method: str(head.method, 20) || 'GET', headers: head.type ? { 'content-type': str(head.type, 300) } : {},
            body: body.length ? body : null, op: str(head.op, 80) || null, author: str(head.author),
          })
        }
        case 'prepare': return peer ? undefined : await this.prepare(Boolean(head.on), str(head.url), str(head.author))
        case 'decide': return peer ? undefined : this.fetcher.decide(str(head.id), head.decision as ApprovalDecision)
        case 'hide': return peer && this.preparing ? undefined : this.hide(str(head.selector, 400).trim(), str(head.label, 80), str(head.author), Boolean(head.off))
        case 'refuse':
          if (peer) return
          this.keep(() => this.kept.setRefuse(Boolean(head.on)))
          return this.tellRefuse()
        case 'asset': return await this.asset(peer, head)
        case 'fetch': return await this.answer(peer, head, body)
        case 'document': {
          const page = this.pageOf(peer, head)
          if (!page) throw new Error('The page was closed')
          const from = this.fromOf(page, head)
          if (!head.inline && !(await this.hosterAlso(page, peer, str(head.url), Boolean(head.alone)))) throw new Error('Not open for you')
          if (page.origins.size < 200) page.origins.add(new URL(str(head.url)).origin)
          const guest = Boolean(peer) && this.fetcher.isClosed(str(head.url)) && !page.asked.has(str(head.url))
          const request = { url: str(head.url), method: 'GET', headers: {}, body: null, from, navigation: true, guest }
          let frame = head.inline ? undefined : page.frames.get(`${guest} ${request.url}`)
          if (!frame || Date.now() - frame.atMs > TOGETHER_MS || frame.atMs < page.changedAt) {
            frame = { atMs: Date.now(), made: this.site.document(request, head.inline ? new TextDecoder().decode(body) : undefined) }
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
      else this.send(peer, { t: 'notice', message: head.t === 'open' ? 'That address cannot be opened.' : 'The companion could not do that.' })
    }
  }

  private async asset(peer: string, head: Head): Promise<void> {
    const page = this.pageOf(peer, head)
    if (!page) throw new Error('The page was closed')
    const url = str(head.url)
    const from = this.fromOf(page, head)
    if (!peer) void this.hosterAlso(page, peer, url, Boolean(head.alone))
    const bare = Boolean(peer) && this.fetcher.isClosed(url) && !page.asked.has(url)
    const kind = (['script', 'module', 'style'].includes(str(head.kind)) ? head.kind : 'raw') as AssetKind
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
    }
    // A submission is the same one however its body differs between copies (ids, timestamps).
    const { key, writes } = questionOf({ t: 'fetch', url, method, op, k: head.k }, body)
    if (writes && alone) {
      if (op) this.send(peer, { t: 'notice', message: 'Nothing was submitted: “Just me” is on.' })
      return this.send(peer, { t: 'reply', id: head.id, status: 403, headers: {}, url, gz: false })
    }
    if (!writes && !(await this.hosterAlso(page, peer, url, alone))) return this.send(peer, { t: 'reply', id: head.id, status: 403, error: 'Not open for you' })
    let record = page.records.get(key)
    if (!record) page.records.set(key, record = { answers: [], recent: null, wanted: new Set() })
    const who = `${peer}${alone ? ' alone' : ''}`

    // Repeating the past: what the hoster's copy got then.
    let answer: Answer | undefined = writes && op ? record.answers[0] : Number.isInteger(head.n) && Number(head.n) >= 0 ? record.answers[Number(head.n)] : undefined
    // What a page submits by itself later on was submitted before this copy opened, if the hoster had the page
    // for longer: then that is the answer here, too.
    const sign = writes ? digest(body) : ''
    if (!answer && writes && !op && peer) {
      const left = record.answers.filter(a => !a.given.has(who))
      answer = left.find(a => a.sign === sign) ?? left[0]
    }
    const { recent } = record
    if (!answer && !(writes && !peer) && recent && !recent.given.has(who) && Date.now() - recent.atMs < (writes ? SPEAKER_MS : TOGETHER_MS) && (writes || recent.atMs >= page.changedAt)) answer = recent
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
      const made: Answer = answer = { atMs: Date.now(), sign, given: new Set(), response: this.fetcher.fetch(request) }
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
    const { status, headers, bytes, url: finalUrl } = await answer.response
    const packed = pack(bytes, headers['content-type'] ?? '')
    this.send(peer, { t: 'reply', id: head.id, status, headers, url: finalUrl, gz: packed.gz, stream: Boolean(answer.live) }, packed.bytes)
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
    const target = this.options.guard.checkUrl(url, { websocket: true })
    const from = this.fromOf(page, head)
    if (!(await this.hosterAlso(page, peer, url, user.alone))) return closed(1008)
    const slot = user.key.split('|').slice(0, 2).join('|')
    const strict = await this.fetcher.speaksForHoster(url, from)
    const headers = await this.fetcher.socketHeaders(url, from)
    if (!headers) return closed(1008)
    const shared = strict || (page.acted.has(slot) && !user.alone)
    const known = shared && [...page.sockets].find(s => s.shared && s.slot === slot && !s.users.has(id))
    if (known) {
      known.users.set(id, user)
      for (const { head: h, body } of known.log) this.send(peer, { ...h, key: user.key, copy: user.copy }, body)
      return
    }
    if (page.over || page.sockets.size >= MAX_SOCKETS) return closed(1013)
    const protocols = Array.isArray(head.protocols) ? head.protocols.map(p => str(p, 200)) : []
    const ws = new WebSocket(url, protocols, {
      headers, origin: new URL(from).origin, lookup: this.options.guard.lookupFor(target) as never, handshakeTimeout: 20_000, maxPayload: 8 * 1024 * 1024, followRedirects: false,
    })
    const socket: Socket = { ws, slot, shared, strict, log: [], users: new Map([[id, user]]), sent: 0, sentOps: new Set(), queue: [] }
    page.sockets.add(socket)
    const all = (h: Head, body?: Uint8Array): void => {
      socket.log.push({ head: h, body })
      if (socket.log.length > MAX_SOCKET_LOG) socket.log.splice(1, 1)
      for (const u of socket.users.values()) this.send(u.peer, { ...h, key: u.key, copy: u.copy }, body)
    }
    ws.on('open', () => {
      all({ t: 'ws-opened', protocol: ws.protocol })
      for (const go of socket.queue.splice(0)) go()
    })
    ws.on('message', (data: Buffer | ArrayBuffer | Buffer[], binary) => {
      const bytes = Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data as Buffer)
      all({ t: 'ws-message', binary }, new Uint8Array(bytes))
    })
    ws.on('error', () => {})
    ws.on('close', (code, reason) => {
      page.sockets.delete(socket)
      all({ t: 'ws-closed', code, reason: reason.toString() })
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
        other.ws.terminate()
      }
    } else if (socket.shared) {
      // Sent by the page itself: one copy speaks for all. Another that takes over starts where that one was.
      const speaker = [...socket.users.values()].find(u => !u.alone && !(socket.strict && u.peer))
      if (user !== speaker || Number(head.i) < socket.sent) return
      socket.sent = Number(head.i) + 1
    } else socket.sent = Math.max(socket.sent, Number(head.i) + 1 || 0)
    const go = (): void => socket.ws.send(head.binary ? body : new TextDecoder().decode(body))
    if (socket.ws.readyState === WebSocket.CONNECTING) socket.queue.push(go)
    else if (socket.ws.readyState === WebSocket.OPEN) go()
  }

  async close(): Promise<void> {
    const { page } = this
    this.page = null
    this.leaveAll()
    this.release(page)
    this.fetcher.close()
    await this.rewriter.close()
  }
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
