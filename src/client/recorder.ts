// SPDX-License-Identifier: MIT
// Keeps what a page was made of in the room's log, so that it can be played back: the document, its
// files, and every answer the hoster's copy got. Packs of frames go into the log's content store
// (encrypted there like the room's other content), and an entry in the topic points at each.
import { questionOf } from '../shared/requests.js'
import { encodeFrame, type Frame, type Head } from '../shared/wire.js'
import type { DocumentHead, PageHead } from '../types.js'
import type { Downloads } from './sandbox.js'

/** What this needs of a session: Chronolog's content store. */
export interface ContentStore {
  put(bytes: Uint8Array, options?: { visibility?: 'public' | 'private'; mediaType?: string }): Promise<unknown>
  get(ref: unknown): Promise<Uint8Array | null>
  visibilityFor?(domain?: string): 'public' | 'private'
}

const PACK_BYTES = 2 * 1024 * 1024
/** Soon after a page opened or someone did something; a page that only ticks fills its packs slowly. */
const SOON_MS = 2_000
const LATER_MS = 30_000
const MAX_PAGE_BYTES = 96 * 1024 * 1024
const NONE = new Uint8Array(0)

/** Frames one after the other, each with its length ahead. */
export function joinFrames(frames: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(frames.reduce((n, f) => n + 4 + f.length, 0))
  const view = new DataView(out.buffer)
  let at = 0
  for (const f of frames) {
    view.setUint32(at, f.length)
    out.set(f, at + 4)
    at += 4 + f.length
  }
  return out
}

export const hashesOf = (head: Head): string[] => [
  ...(head.hash ? [String(head.hash)] : []), ...(head.file ? [String(head.file)] : []), ...Object.values((head.modules ?? {}) as Record<string, string>),
  ...((head.document as DocumentHead | undefined)?.needs ?? []).flatMap(n => (n.hash ? [n.hash] : [])),
]

interface Asked { key: string; loose: string; n: number; writes: boolean; method: string; url: string; op: string | null }

export class Recorder {
  private page: PageHead | null = null
  private waiting: Uint8Array[] = []
  private bytes = 0
  private total = 0
  private timer: ReturnType<typeof setTimeout> | null = null
  private soon = false
  /** Questions of the hoster's copies that wait for an answer. */
  private readonly asked = new Map<number, Asked>()
  private readonly turns = new Map<string, number>()
  private readonly answered = new Set<string>()
  /** In which pack each file is, over all pages of this sharing. */
  private readonly packed = new Map<string, unknown>()
  private fresh: string[] = []
  private saving: Promise<unknown> = Promise.resolve()
  private secret = false
  /** Only the hoster has the page so far: nothing of it goes into the log until they show it. */
  private held = false

  constructor(
    private readonly store: ContentStore,
    private readonly downloads: Downloads,
    /** Adds an entry to the topic. */
    private readonly note: (pageId: string, ref: unknown) => Promise<boolean>,
    private readonly isPersonal: (url: string) => boolean,
    private readonly failed: (message: string) => void,
  ) {}

  private get now(): number { return this.page ? Math.max(0, Date.now() - this.page.now) : 0 }

  private add(head: Head, body: Uint8Array = NONE): void {
    if (!this.page) return
    const frame = encodeFrame(head, body)
    this.total += frame.length
    if (this.total > MAX_PAGE_BYTES) {
      this.pause()
      this.page = null
      return this.failed('This page is too large to record any further. It goes on, but playing it back ends here.')
    }
    this.waiting.push(frame)
    this.bytes += frame.length
    if (this.bytes > PACK_BYTES && !this.held) return this.save()
    this.plan(this.soon || this.now < 30_000)
  }

  private plan(soon: boolean): void {
    if (this.held) return
    if (this.timer && !soon) return
    if (this.timer && this.soon) return
    if (this.timer) clearTimeout(this.timer)
    this.soon = soon
    this.timer = setTimeout(() => this.save(), soon ? SOON_MS : LATER_MS)
  }

  /** Someone did something: what comes of it should not wait long. */
  hurry(): void { if (this.page) this.plan(true) }

  /** Files are kept once; later pages say where they are. */
  private files(hashes: string[]): void {
    const elsewhere = new Map<unknown, string[]>()
    for (const hash of new Set(hashes)) {
      const ref = this.packed.get(hash)
      if (ref) elsewhere.set(ref, [...(elsewhere.get(ref) ?? []), hash])
      else if (!this.fresh.includes(hash)) {
        const frame = this.downloads.raw(hash)
        if (!frame) continue
        this.fresh.push(hash)
        this.add(frame.head, frame.body)
      }
    }
    for (const [ref, there] of elsewhere) this.add({ t: 'files', ref, hashes: there })
  }

  /** Cookies scripts may read are often sign-ins too. */
  private without<T extends DocumentHead>(head: T): T { return this.isPersonal(head.url) ? { ...head, cookies: [], storage: { local: {}, session: {} } } : head }

  /** Ends the page here. One that was never shown leaves nothing behind. */
  pause(): void {
    if (this.held) this.waiting = this.fresh = []
    this.save()
    this.page = null
  }

  /** The page is for everyone now, with all that came so far. */
  release(): void {
    this.held = false
    this.hurry()
  }

  open(page: PageHead, html: Uint8Array, gz: boolean, held: boolean): void {
    this.pause()
    this.held = held
    this.page = page
    this.total = 0
    this.secret = false
    this.asked.clear()
    this.turns.clear()
    this.answered.clear()
    this.files(hashesOf({ t: 'page', document: page }))
    this.add({ t: 'page', page: this.without(page), gz }, html)
  }

  /** `copy`: which of the hoster's copies. A fresh copy asks from the start again, and gets the answers of that time. */
  ask(copy: number, head: Head, body?: Uint8Array): void {
    if (head.t === 'signed-in') this.secret = true
    if (!this.page || head.id === undefined) return
    const q = questionOf(head, body)
    const turn = `${copy} ${q.key}`
    const n = this.turns.get(turn) ?? 0
    this.turns.set(turn, n + 1)
    const known = `${n} ${q.key}`
    if (this.answered.has(known)) return
    this.asked.set(head.id as number, {
      ...q,
      n,
      method: String(head.method ?? 'GET').toUpperCase(),
      url: String(head.url ?? ''),
      op: typeof head.op === 'string' && head.op ? head.op : null,
    })
  }

  /** An answer, or something the site sent by itself. `after`: the last action that had happened here. */
  hear({ head, body }: Frame, after: string | null): void {
    if (!this.page) return
    const when = { at: this.now, after }
    if (head.t.startsWith('ws-')) {
      const { copy: _, ...rest } = head
      return this.add({ ...rest, ...when }, body)
    }
    const q = this.asked.get(head.id as number)
    if (!q) return
    const { key, loose, n, method, url, writes, op } = q
    if (head.t === 'part') {
      if (head.end) this.asked.delete(head.id as number)
      return this.add({ t: 'part', key, n, end: head.end, ...when }, body)
    }
    if (head.t !== 'reply') return
    if (!head.stream) this.asked.delete(head.id as number)
    this.answered.add(`${n} ${key}`)
    this.files(hashesOf(head))
    const { id: _, ...reply } = head
    if (reply.document) reply.document = this.without(reply.document as DocumentHead)
    // What a site answers to a password may be as good as the password.
    const hidden = q.writes && this.secret
    const req = url ? { method, url, writes, op: op ?? after } : undefined
    this.add({ t: 'answer', key, loose, n, ...(req ? { req } : {}), reply: hidden ? { ...reply, gz: false } : reply, ...when }, hidden ? NONE : body)
  }

  private save(): void {
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
    this.soon = false
    const { page, waiting, fresh } = this
    this.waiting = []
    this.fresh = []
    this.bytes = 0
    if (!page || !waiting.length) return
    this.saving = this.saving.then(async () => {
      const visibility = this.store.visibilityFor?.()
      const ref = await this.store.put(joinFrames(waiting), { mediaType: 'application/x-chronolog-browser', ...(visibility ? { visibility } : {}) })
      for (const hash of fresh) this.packed.set(hash, ref)
      if (!(await this.note(page.id, ref))) throw new Error('refused')
    }).catch(() => this.failed('Part of this page could not be recorded.'))
  }

  /** The rest goes into the log. */
  async close(): Promise<void> {
    this.pause()
    await this.saving
  }
}
