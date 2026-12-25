// SPDX-License-Identifier: MIT
// The frame a shared page lives in, seen from outside: it holds the downloads, answers the
// runtime's questions through `link`, and feeds it other people's actions in the log's order.
import RUNTIME from 'cb:runtime'
import type { Anchor, CanvasFrame, Cover, Hide, PageHead, PageOp, Pointer, SharedLens, Sum, View } from '../types.js'
import { unpack } from './unpack.js'
import type { Frame, Head } from '../shared/wire.js'

/** No network, no storage, no origin. Everything comes in through one port. */
const POLICY = "default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval' blob: data:; style-src 'unsafe-inline' blob: data:; img-src blob: data:; font-src blob: data:; media-src blob: data:; worker-src blob: data:; connect-src blob: data:; frame-src blob: data:; form-action 'none'"
const BOOT = `<!doctype html><meta http-equiv="Content-Security-Policy" content="${POLICY}"><script>${RUNTIME.replaceAll('</script', '<\\/script')}</script>`

export const SECRET_SELECTORS = [
  'input[type="password" i]', '[autocomplete*="cc-" i]', '[autocomplete*="-password" i]', '[autocomplete="one-time-code" i]', '[data-chronolog-redact]', '[data-sensitive]',
]

export interface Link { send(head: Head, body?: Uint8Array): void }

export interface SandboxHandlers {
  onOp(op: PageOp): void
  onDraft(op: PageOp): void
  /** The page wants to go somewhere. `auto`: by itself, not because of anyone. */
  onOpen(to: { url: string; method?: string; type?: string; op: string | null; auto: boolean; newTab?: boolean }, body?: Uint8Array): void
  onMoved(at: { url: string; title: string; back?: boolean; forward?: boolean }): void
  /** An action found nothing to act on: this copy differs there. */
  onMissed(): void
  /** What happened here happened in another order than the log says. */
  onDisorder(): void
  /** The frame no longer holds the page. */
  onLost(): void
  onNotice(message: string): void
  onHere?(here: Here): void
  /** Where the others' pointers are, in pixels of the frame. */
  onSpots?(spots: Spot[]): void
  /** This person scrolled by themselves. */
  onStrayed?(): void
  /** Where the element is that would go, while this person points at one; null once that is over. */
  onPicking?(box: { x: number; y: number; width: number; height: number } | null): void
  onPicked?(hide: { selector: string; label: string; mode?: 'hide' | 'blur' }): void
  /** The user clipped an entity/card to the multi-tab Synthesis Board. */
  onClipped?(card: { url: string; title: string; text: string; image?: string; structuredHtml?: string; anchor?: Anchor }): void
  /** A lens actionGuard intercepted a destructive click/submit and needs host confirmation UI. */
  onGuardConfirm?(req: { id: string; guard: { id: string; selector: string; message: string }; label: string }): void
  /** The user selected text and may choose to highlight it for everyone. */
  onSelected?(selection: { quote: string; at?: Anchor } | null): void
  /** The hoster opened or closed a native file picker. */
  onFilePicking?(on: boolean): void
  /** Remote input captured in Mirror Mode to forward to the hoster's browser. */
  onMirrorInput?(input: Record<string, unknown>): void
  /** This copy answered a cookie box by itself, with the button of that name. */
  onRefused?(label: string): void
  /** What this copy still sees on top of the page, to take off. */
  onLook?(look: { leftovers: Array<{ selector: string; text: string }>; scrollLocked: boolean; contentHidden: boolean }): void
}

/** Where this person points or looks now. `p` is null once the pointer left the page. */
export interface Here { p?: Pointer | null; down?: boolean; ping?: boolean; v?: View; frame?: number[] }
export interface Spot { who: string; x: number; y: number; off?: 'top' | 'bottom' | 'left' | 'right' }

type Message = { t: string } & Record<string, any>
interface Doc { port: MessagePort; frame: number[]; has: Set<string>; ready: boolean; queue: Message[] }
interface Child { frame: number[]; port: MessagePort; still: boolean }
/** An action that happened here. Typing takes a while: it has a beginning and an end. */
interface Done { op: PageOp; /** Its place in the log; 0 while it has none. */ seq: number; /** Told to the page, or by it. */ told: boolean; began: number; ended: number; own: boolean; atMs: number }

const here = (a: PageOp, b: PageOp): boolean => String(a.frame ?? '') === String(b.frame ?? '') && JSON.stringify(a.at?.host) === JSON.stringify(b.at?.host)
  && (a.at?.id || b.at?.id ? a.at?.id === b.at?.id : a.at?.path === b.at?.path)

const moves = (o: PageOp): boolean => o.kind === 'drag' || o.kind === 'wheel'

/** Whether it matters that `b`, which comes after `a` in the log, may have come first here. */
function wrong(a: Done, b: Done): boolean {
  const [x, y] = [a.op, b.op]
  // Dragging and zooming a map add up, whoever was first.
  if (moves(x) && moves(y)) return false
  // Texts are put together in the log's order wherever they were typed.
  if (x.kind === 'text' && y.kind === 'text') return false
  // The other pressed Enter in the middle of this text.
  if (y.kind === 'text' && b.began < a.ended && here(x, y)) return true
  if (a.ended < b.ended) return false
  // Twice the same is the same in any order.
  return !(x.kind === y.kind && x.kind !== 'select' && !x.px && here(x, y) && x.key === y.key && x.on === y.on && x.mods === y.mods)
}

/** How long an action may take to get into the log before nothing waits for it any more. */
const UNSAID_MS = 5_000
const TYPING_MS = 20_000
/** Everyone's order is compared this far back. */
const COMPARED = 100

/** Downloads outlive pages, so the next page of the same site sends only what is new. */
export class Downloads {
  private readonly blobs = new Map<string, Frame>()
  /** On their way from the site. */
  private readonly coming = new Map<string, { frame: Promise<Frame | null>; done(frame: Frame | null): void }>()

  add(frame: Frame): void {
    const hash = String(frame.head.hash)
    this.blobs.set(hash, frame)
    this.arrived(hash, frame)
  }

  expect(hash: string): void {
    let done: (frame: Frame | null) => void
    const frame = new Promise<Frame | null>(resolve => { done = resolve })
    this.coming.set(hash, { frame, done: done! })
  }

  private arrived(hash: string, frame: Frame | null): void {
    this.coming.get(hash)?.done(frame)
    this.coming.delete(hash)
  }

  /** Nobody is there any more to send what the site does not. */
  giveUp(): void { for (const hash of [...this.coming.keys()]) this.arrived(hash, null) }

  isWaiting(hashes: string[]): boolean { return hashes.some(h => this.coming.has(h)) }

  drop(hashes: string[]): void { for (const h of hashes) this.blobs.delete(h) }

  /** As it came. */
  raw(hash: string): Frame | undefined { return this.blobs.get(hash) }

  /** Told to the companion, so that nothing comes twice: each file, and what it takes. */
  get has(): Array<[string, number]> { return [...this.blobs].map(([hash, { body }]) => [hash, body.length]) }

  async get(hash: string): Promise<[string, string, ArrayBuffer] | null> {
    const found = this.blobs.get(hash) ?? await this.coming.get(hash)?.frame
    return found ? [hash, String(found.head.type), await unpack(found.body, Boolean(found.head.gz))] : null
  }
}

let copies = 0
let nextId = 1

export class Sandbox {
  readonly element: HTMLIFrameElement
  private readonly docs = new Map<string, Doc>()
  private readonly asked = new Map<number, { doc: Doc; id: number; url: string; child?: Child }>()
  readonly copy = ++copies
  private readonly sockets = new Set<string>()
  /** What the hoster took off or blurred on the page: also for documents that are yet to open. */
  private hides: Array<{ selector: string; mode?: 'hide' | 'blur' }> = []
  /** Active shared multiplayer Web Lenses applied to every document in this sandbox. */
  private lenses: SharedLens[] = []
  private closed = false
  private answered = false
  private loaded = false
  private live = false
  private queued: Array<{ frame?: number[]; m: Message }> = []
  /** Actions that happened here. */
  private readonly done = new Map<string, Done>()
  private clock = 0
  /** Something secret was typed here, which no other copy could get back. */
  holdsSecret = false

  constructor(
    readonly page: PageHead,
    private readonly html: string,
    private readonly downloads: Downloads,
    private readonly link: Link,
    private readonly on: SandboxHandlers,
    /** Only repeats what was, and never asks anything new. */
    private readonly replay = false,
    /** Live Host DOM Mirror mode: script-free static DOM patched from host. */
    readonly mirror = false,
  ) {
    const el = this.element = document.createElement('iframe')
    el.setAttribute('sandbox', 'allow-scripts allow-forms allow-pointer-lock')
    el.setAttribute('title', 'Shared page')
    el.setAttribute('referrerpolicy', 'no-referrer')
    this.show(true)
    el.srcdoc = BOOT
    el.addEventListener('load', () => {
      if (this.docs.size || this.closed) {
        // Writing the page loads the frame again. If nobody answers, it went to another address by a
        // way the runtime does not cover, and has to be opened anew.
        if (this.closed) return
        this.answered = false
        this.docs.get('')?.port.postMessage({ t: 'ping' })
        setTimeout(() => { if (!this.answered && !this.closed) this.on.onLost() }, 4000)
        return
      }
      const { port1, port2 } = new MessageChannel()
      el.contentWindow!.postMessage('cb-port', '*', [port1])
      void this.begin(port2, [], page, html)
    })
  }

  private async begin(port: MessagePort, frame: number[], head: PageHead | Omit<PageHead, 'id' | 'seed' | 'now'>, html: string, still = false): Promise<void> {
    const doc: Doc = { port, frame, has: new Set(), ready: false, queue: [{ t: 'hides', selectors: this.hides }, ...(this.lenses.length ? [{ t: 'lenses', lenses: this.lenses }] : [])] }
    this.docs.set(frame.join('.'), doc)
    port.onmessage = ({ data }) => void this.hear(doc, data as Message)
    const blobs = await this.fresh(doc, head.needs.flatMap(n => (n.hash ? [n.hash] : [])))
    if (this.closed) return
    const { id, seed, now } = this.page
    port.postMessage({ t: 'document', page: { id, seed, now }, head, html, blobs, boot: BOOT, frame, still: still || this.mirror, mirror: this.mirror, secretSelectors: SECRET_SELECTORS })
    for (const [hash] of blobs) doc.has.add(hash)
  }

  /** The files a document does not have yet. It has them once they are posted to it. */
  private async fresh(doc: Doc, hashes: string[]): Promise<Array<[string, string, ArrayBuffer]>> {
    const wanted = [...new Set(hashes)].filter(h => !doc.has.has(h))
    return (await Promise.all(wanted.map(h => this.downloads.get(h)))).filter(b => b !== null)
  }

  /** Something the page's runtime says. It is the site's word, not a member's: nothing here is trusted. */
  private async hear(doc: Doc, m: Message): Promise<void> {
    if (this.closed) return
    const ask = (head: Head, body?: ArrayBuffer | null, child?: Child): void => {
      const id = nextId++
      this.asked.set(id, { doc, id: m.id, url: String(m.url).split('#')[0], child })
      this.link.send({ ...head, id, page: this.page.id }, body ? new Uint8Array(body) : undefined)
    }
    switch (m.t) {
      case 'asset': return ask({ t: 'asset', url: m.url, kind: m.kind, from: m.from })
      case 'fetch': return ask({ t: 'fetch', url: m.url, method: m.method, headers: m.headers, mode: m.mode, credentials: m.credentials, view: m.view, from: m.from, n: m.n, op: m.op, mine: m.mine, k: m.k }, m.body)
      case 'child': {
        const child: Child = { frame: m.frame, port: m.port, still: m.still }
        if (child.frame.length > 6) return
        return ask({ t: 'document', url: m.url, from: m.from, inline: m.inline !== null }, m.inline === null ? null : new TextEncoder().encode(m.inline).buffer as ArrayBuffer, child)
      }
      case 'ws-open':
        this.sockets.add(m.key)
        return this.link.send({ t: 'ws-open', copy: this.copy, page: this.page.id, key: m.key, url: m.url, protocols: m.protocols, from: m.from })
      case 'ws-send': return this.link.send({ t: 'ws-send', copy: this.copy, key: m.key, binary: m.binary, op: m.op, mine: m.mine, k: m.k, i: m.i }, new Uint8Array(m.body))
      case 'ws-close':
        this.sockets.delete(m.key)
        return this.link.send({ t: 'ws-close', copy: this.copy, key: m.key })
      case 'cookie': return this.link.send({ t: 'cookie', value: m.value, url: m.url })
      case 'storage': return this.link.send({ t: 'storage', kind: m.kind, op: m.op, key: m.key, value: m.value, url: m.url })
      case 'op':
        this.note(m.op, true, true)
        return this.on.onOp({ ...m.op, pageId: this.page.id })
      case 'draft':
        this.note(m.op, false, true)
        return this.on.onDraft({ ...m.op, pageId: this.page.id })
      case 'did': {
        const d = this.done.get(m.opId)
        if (!d) return
        d.ended = ++this.clock
        d.began = Math.min(d.began, d.ended)
        return this.compare()
      }
      // Typed, and taken back again
      case 'nothing': return void this.done.delete(m.opId)
      case 'open': return m.top ? this.on.onOpen({ url: m.url, method: m.method, type: m.type, op: m.op, auto: m.auto, newTab: Boolean(m.newTab) }, m.body && new Uint8Array(m.body)) : undefined
      case 'moved': return doc.frame.length ? undefined : this.on.onMoved(m as never)
      case 'missed': return this.on.onMissed()
      case 'pong': return void (this.answered = true)
      case 'here': return this.on.onHere?.({ ...('p' in m ? { p: m.p, down: Boolean(m.down), ...(m.ping ? { ping: true } : {}) } : { v: m.v }), ...(doc.frame.length ? { frame: doc.frame } : {}) })
      case 'spots': return doc.frame.length || !Array.isArray(m.spots) ? undefined : this.on.onSpots?.(m.spots.map((s: Spot) => ({ who: String(s.who), x: Number(s.x) || 0, y: Number(s.y) || 0, ...(s.off ? { off: s.off } : {}) })))
      case 'strayed': return this.on.onStrayed?.()
      case 'place':
        this.placed?.(m.place)
        return void (this.placed = null)
      case 'finished': return this.finishing?.()
      case 'notice': return this.on.onNotice(String(m.message).slice(0, 300))
      case 'look':
        if (doc.frame.length) return
        return this.on.onLook?.({
          leftovers: Array.isArray(m.leftovers) ? m.leftovers.slice(0, 8).map((item: { selector?: string; text?: string }) => ({ selector: String(item.selector ?? '').slice(0, 200), text: String(item.text ?? '').slice(0, 80) })) : [],
          scrollLocked: Boolean(m.scrollLocked),
          contentHidden: Boolean(m.contentHidden),
        })
      case 'picking': return doc.frame.length ? undefined : this.on.onPicking?.(m.box ?? null)
      case 'picked': return doc.frame.length ? undefined : this.on.onPicked?.({ selector: String(m.selector).slice(0, 400), label: String(m.label).slice(0, 80), mode: m.mode === 'blur' ? 'blur' : 'hide' })
      case 'clipped': return doc.frame.length ? undefined : this.on.onClipped?.(m.card as { url: string; title: string; text: string; image?: string; structuredHtml?: string; anchor?: Anchor })
      case 'guard-confirm': return doc.frame.length ? undefined : this.on.onGuardConfirm?.({ id: String(m.id ?? ''), guard: m.guard as { id: string; selector: string; message: string }, label: String(m.label ?? '') })
      case 'selected': return doc.frame.length ? undefined : this.on.onSelected?.(m.quote ? { quote: String(m.quote).slice(0, 160), at: m.at as Anchor | undefined } : null)
      case 'file-picking': return this.on.onFilePicking?.(Boolean(m.on))
      case 'mirror-input': return this.on.onMirrorInput?.(m.input as Record<string, unknown>)
      case 'refused': return this.on.onRefused?.(String(m.label).slice(0, 80))
      case 'covers':
        for (const tell of this.asking.splice(0)) tell(m.covers as Cover[])
        return
      case 'sum':
        for (const tell of this.summed.splice(0)) tell(m.sum as Sum)
        return
      case 'watching': return this.on.onNotice('You are watching only. Ask the person sharing for control.')
      case 'file-refused': return this.on.onNotice('Only the person sharing can choose files from their computer.')
      case 'secret-refused': return this.on.onNotice('Only the person sharing can fill in passwords and card fields.')
      case 'secret':
        this.holdsSecret = true
        this.link.send({ t: 'signed-in', url: m.url })
        return this.on.onNotice('Passwords and card numbers stay on your computer: others do not see what you type here.')
      case 'loaded':
        doc.ready = true
        doc.port.postMessage({ t: 'may', ...this.may })
        for (const waiting of doc.queue.splice(0)) doc.port.postMessage(waiting)
        if (doc.frame.length) {
          if (this.live) doc.port.postMessage({ t: 'sync', live: true })
          return
        }
        this.loaded = true
        return this.flush()
      case 'synced':
        if (doc.frame.length) return
        this.syncs.get(m.id)?.()
        return void this.syncs.delete(m.id)
    }
  }

  /** The address of something that is on its way. */
  addressOf(id: unknown): string | undefined { return this.asked.get(id as number)?.url }

  /** A frame from the hoster that belongs to this page. */
  async take({ head, body }: Frame): Promise<void> {
    if (this.closed) return
    if (head.t === 'reply') {
      const { id } = head
      const asked = this.asked.get(id as number)
      if (!asked) return
      if (!head.stream) this.asked.delete(id as number)
      const { doc, child } = asked
      if (child) {
        const inner = head.document as PageHead | undefined
        if (!inner) return
        const opened = this.begin(child.port, child.frame, inner, new TextDecoder().decode(await unpack(body, Boolean(head.gz))), child.still)
        return this.downloads.isWaiting(inner.needs.flatMap(n => n.hash ?? [])) ? undefined : opened
      }
      const file = head.file ? String(head.file) : null
      const hashes = head.modules ? Object.values(head.modules as Record<string, string>) : head.hash ? [String(head.hash)] : []
      const pass = async (): Promise<void> => {
        const blobs = await this.fresh(doc, hashes)
        const bytes = hashes.length ? null : file ? (await this.downloads.get(file))?.[2] ?? null : await unpack(body, Boolean(head.gz))
        if (this.closed) return
        doc.port.postMessage({ ...head, ...(file && !bytes ? { error: 'The file did not come' } : {}), id: asked.id, blobs, body: bytes }, [...(bytes ? [bytes] : [])])
        for (const [hash] of blobs) doc.has.add(hash)
      }
      // The site may take its time. Nothing else waits for that.
      if (this.downloads.isWaiting(file ? [file] : hashes)) void pass()
      else await pass()
    } else if (head.t === 'part') {
      const asked = this.asked.get(head.id as number)
      if (!asked) return
      asked.doc.port.postMessage({ t: 'part', stream: asked.id, end: head.end, body: body.slice().buffer })
      if (head.end) this.asked.delete(head.id as number)
    } else if (head.t.startsWith('ws-')) {
      if (head.copy !== this.copy) return
      const doc = this.docs.get(String(head.key).split('|')[0])
      doc?.port.postMessage({ ...head, body: body.slice().buffer })
    } else if (head.t === 'hides' && head.page === this.page.id) {
      this.hides = (head.hides as Hide[]).map(h => ({ selector: h.selector, ...(h.mode === 'blur' ? { mode: 'blur' as const } : {}) }))
      for (const doc of this.docs.values()) this.tell(doc.frame, { t: 'hides', selectors: this.hides })
    }
  }

  /** Patches a mirrored page's DOM in place without reloading the iframe (with optional WebGL canvas frames & incremental patches). */
  async patchMirror(head: PageHead, html: string, canvasFrames?: CanvasFrame[], incremental?: { patches?: Array<{ selector: string; text?: string; attrs?: Record<string, string | null> }> }): Promise<void> {
    if (this.closed || !this.mirror) return
    const doc = this.docs.get('')
    if (!doc) return
    const blobs = await this.fresh(doc, head.needs.flatMap(n => (n.hash ? [n.hash] : [])))
    if (this.closed) return
    for (const [hash] of blobs) doc.has.add(hash)
    this.tell([], {
      t: 'mirror-patch',
      html,
      blobs,
      needs: head.needs,
      ...(canvasFrames?.length ? { canvasFrames } : {}),
      ...(incremental?.patches?.length ? { incremental: true, patches: incremental.patches } : {}),
    })
  }

  /** Replies to a sandbox actionGuard confirmation prompt so the runtime can replay or cancel the action. */
  replyGuard(id: string, allowed: boolean): void { this.tell([], { t: 'guard-reply', id, allowed }) }

  /** Applies active shared multiplayer Web Lenses to all frames in this sandbox. */
  setLenses(lenses: SharedLens[]): void {
    this.lenses = lenses
    for (const doc of this.docs.values()) this.tell(doc.frame, { t: 'lenses', lenses })
  }

  /** Highlights an anchored element briefly when a collaborator shares a text highlight. */
  highlight(at: Anchor | null, color: string): void { this.tell([], { t: 'highlight', at, color }) }

  private tell(frame: number[] | undefined, m: Message): void {
    const doc = this.docs.get((frame ?? []).join('.'))
    if (doc?.ready) doc.port.postMessage(m)
    else doc?.queue.push(m)
  }

  private note(op: PageOp, ended: boolean, own: boolean): Done {
    let d = this.done.get(op.opId)
    if (!d) this.done.set(op.opId, d = { op, seq: 0, told: false, began: ++this.clock, ended: 0, own, atMs: Date.now() })
    if (op.at) d.op = op
    if (ended) {
      d.told = true
      d.ended = ++this.clock
      d.atMs = Date.now()
    }
    return d
  }

  /** The last action that happened here. */
  get last(): string | null {
    let last: Done | null = null
    for (const d of this.done.values()) if (d.ended > (last?.ended ?? 0)) last = d
    return last?.op.opId ?? null
  }

  /** The log after `after`, in its order. What is new here happens; texts also hear where in the log they ended up. */
  perform(ops: PageOp[], after = Infinity): void {
    this.inLog = { ids: new Set(ops.map(o => o.opId)), after }
    let changed = false
    for (const op of ops) {
      const seq = op.seq ?? 0
      const known = this.done.get(op.opId)
      if (known?.told && known.seq === seq && seq) continue
      changed = true
      if (!known?.told) {
        // Only letters that showed before count as its beginning.
        Object.assign(known ?? this.note(op, false, false), { seq, told: true, ...(known ? {} : { began: Infinity }) })
        this.queued.push({ frame: op.frame, m: { t: 'op', op } })
      } else {
        known.seq = seq
        if (op.kind === 'text') this.queued.push({ frame: op.frame, m: { t: 'seq', opId: op.opId, seq } })
      }
    }
    this.flush()
    if (changed) this.compare()
  }

  /** One more turn of the wheel where the last one was, in this copy only. */
  nudge(op: PageOp, inward: boolean): void { this.tell(op.frame ?? [], { t: 'nudge', op, down: inward ? -120 : 120 }) }

  private inLog = { ids: new Set<string>(), after: Infinity }
  private compare(): void { if (this.disordered()) this.on.onDisorder() }

  /** Whether actions here took another order than the log's, or the log refused one after all. */
  private disordered(): boolean {
    const { ids, after } = this.inLog
    const recent = [...this.done.values()].filter(d => d.ended && d.seq).sort((a, b) => a.seq - b.seq).slice(-COMPARED)
    return recent.some((b, i) => (b.seq > after && !ids.has(b.op.opId)) || recent.slice(0, i).some(a => wrong(a, b)))
  }

  /** This person is in the middle of something, or it is still on its way to the log. */
  get busy(): boolean {
    const now = Date.now()
    return [...this.done.values()].some(d => d.own && !d.seq && now - d.atMs < (d.ended ? UNSAID_MS : TYPING_MS))
  }

  /** Goes up with everything that happens. */
  get age(): number { return this.clock }

  /** Whether everything in the log that happened in the other copy happened here too. */
  covers(other: Sandbox): boolean { return [...other.done].every(([id, d]) => !d.seq || Boolean(this.done.get(id)?.ended)) }

  private flush(): void {
    if (!this.loaded) return
    for (const { frame, m } of this.queued.splice(0)) this.tell(frame, m)
    for (const m of this.unsent.splice(0)) this.tell([], m)
    if (this.live) return
    if (this.replay) return
    this.live = true
    for (const { frame } of this.docs.values()) if (frame.length) this.tell(frame, { t: 'sync', live: true })
    void this.sync()
  }

  private readonly syncs = new Map<number, () => void>()
  private readonly unsent: Message[] = []
  /** Something was done on the page before this copy opened. */
  get hasPast(): boolean { return this.done.size > 0 }

  /** Until the page shows and has repeated everything it was told so far. */
  sync(): Promise<void> {
    return new Promise(resolve => {
      const id = nextId++
      this.syncs.set(id, resolve)
      const m = { t: 'sync', id, live: !this.replay }
      if (this.loaded) this.tell([], m)
      else this.unsent.push(m)
    })
  }

  draft(op: PageOp): void {
    if (!this.loaded || this.done.get(op.opId)?.told) return
    this.note(op, false, false)
    this.tell(op.frame, { t: 'draft', op })
  }

  /** Another person's pointer; null once it is gone. Nothing waits for a page that is still opening. */
  point(who: string, p: Pointer | null): void { if (this.loaded) this.tell([], { t: 'point', who, p }) }
  /** Scrolls to what another person has in view. */
  look(v: View, frame: number[] = []): void { if (this.docs.get(frame.join('.'))?.ready) this.tell(frame, { t: 'view', v }) }
  /** Has the page say what this person has in view. */
  where(): void { if (this.loaded) this.tell([], { t: 'where' }) }

  private placed: ((place: unknown) => void) | null = null
  /** Where this person is on the page: scrolled, focus, caret. */
  /** The same things are off here as in another copy of the page. */
  hideAll(like: Sandbox): void { this.hides = like.hides }

  /** The next click hides, blurs, or clips the clicked element to the Synthesis Board. */
  pick(on: boolean, mode: 'hide' | 'blur' | 'clip' = 'hide'): void { this.tell([], { t: 'pick', on, mode }) }
  /** Non-destructive spotlight pointer mode: clicking highlights without triggering page actions. */
  setSpotlight(on: boolean): void { this.tell([], { t: 'spotlight', on }) }
  /** Local page mute: silences video/audio on this tab without affecting others. */
  setMuted(on: boolean): void { for (const doc of this.docs.values()) this.tell(doc.frame, { t: 'mute', on }) }
  /** Force-clears scroll lock on html/body when a leftover overlay froze scrolling. */
  unlockScroll(): void { this.tell([], { t: 'unlock-scroll' }) }

  private asking: Array<(covers: Cover[]) => void> = []
  /** What lies over the page right now. A page that is too busy to say counts as clear. */
  coverings(): Promise<Cover[]> {
    return Promise.race([
      new Promise<Cover[]>(resolve => {
        this.asking.push(resolve)
        this.tell([], { t: 'covers' })
      }),
      new Promise<Cover[]>(r => setTimeout(r, 4000, [])),
    ])
  }

  private summed: Array<(sum: Sum) => void> = []
  sum(): Promise<Sum> {
    return Promise.race([
      new Promise<Sum>(resolve => {
        this.summed.push(resolve)
        this.tell([], { t: 'sum' })
      }),
      new Promise<Sum>(r => setTimeout(r, 4000, { lines: [], over: [] })),
    ])
  }

  place(): Promise<unknown> {
    return new Promise(resolve => {
      this.placed = resolve
      this.tell([], { t: 'place' })
    })
  }
  private finishing: (() => void) | null = null
  /** What is being typed here counts as said now. */
  finish(): Promise<void> {
    return new Promise(resolve => {
      const started = Date.now()
      const go = (): void => {
        const docs = [...this.docs.values()].filter(d => d.ready)
        if (!docs.length && this.docs.size && Date.now() - started < 500) return void setTimeout(go, 20)
        let left = docs.length
        this.finishing = () => { if (--left <= 0) resolve() }
        if (!left) return resolve()
        for (const { port } of docs) port.postMessage({ t: 'finish' })
        setTimeout(resolve, 500)
      }
      go()
    })
  }
  restore(place: unknown): void { this.tell([], { t: 'restore', place }) }

  /** Out of sight, a copy goes on following. */
  show(visible: boolean): void {
    const { element: el } = this
    el.style.visibility = visible ? '' : 'hidden'
    el.inert = !visible
    el.dataset.testid = visible ? 'shared-browser-frame' : 'hidden-frame'
  }

  private may = { act: true, secrets: true, refuse: false }
  /** `refuse`: this copy answers cookie boxes by itself, for everyone. */
  allow(act: boolean, secrets: boolean, refuse = false): void {
    if (this.may.act === act && this.may.secrets === secrets && this.may.refuse === refuse) return
    this.may = { act, secrets, refuse }
    for (const doc of this.docs.values()) if (doc.ready) doc.port.postMessage({ t: 'may', ...this.may })
  }

  remove(): void {
    if (this.closed) return
    this.closed = true
    for (const key of this.sockets) this.link.send({ t: 'ws-close', copy: this.copy, key })
    for (const { port } of this.docs.values()) port.close()
    this.element.remove()
  }
}
