// SPDX-License-Identifier: MIT
// Plays a recorded page back: the page runs again, in the same sandbox and with the same runtime,
// and gets its answers from the log instead of the site. Nothing leaves this computer.
import { questionOf } from '../shared/requests.js'
import type { RecordedRequest } from '../shared/workflow-export.js'
import { decodeFrame, type Frame, type Head } from '../shared/wire.js'
import type { PageHead, PageOp, PageRecord } from '../types.js'
import { hashesOf, type ContentStore } from './recorder.js'
import { Downloads, Sandbox } from './sandbox.js'
import { unpack } from './unpack.js'

interface HistoryPage {
  readonly commands: ReadonlyArray<{
    readonly authorHex: string
    readonly authorTimeMs: number | null
    readonly parts: ReadonlyArray<{ readonly topic: string; readonly command?: string; readonly input?: unknown; readonly outcome?: string }>
  }>
  readonly next: string
  readonly more: boolean
}
/** Chronolog's `history`: the log's entries in order, whatever its state still holds. */
export type History = (options: { topics: string[]; cursor?: string; limit: number }) => Promise<HistoryPage>

const PAUSE_MS = 1500
const READY_MS = 15_000

/** One moment of a recording. */
interface Moment { atMs: number; op?: PageOp; frame?: Frame }
interface Answer { head: Head; body: Uint8Array }

export class Recording {
  readonly ops: PageOp[] = []
  readonly requests: RecordedRequest[] = []
  readonly moments: Moment[] = []
  readonly answers = new Map<string, Answer[]>()
  readonly loose = new Map<string, Answer[]>()
  readonly downloads = new Downloads()

  private constructor(readonly head: PageHead, readonly html: string) {}

  /** Reads the page's entries from the log, and their contents. */
  static async load(record: PageRecord, topic: string, history: History, store: ContentStore): Promise<Recording> {
    const ops: PageOp[] = []
    const refs: unknown[] = []
    let open = false
    // A hoster who reconnects opens the same page again, and it starts anew.
    let over = false
    let cursor: string | undefined
    for (;;) {
      const { commands, next, more } = await history({ topics: [topic], cursor, limit: 500 })
      for (const { authorHex, authorTimeMs, parts } of commands) {
        for (const part of parts) {
          if (part.topic !== topic || part.outcome !== 'accepted') continue
          const { cmd = part.command, ...input } = part.input as Record<string, unknown>
          const atMs = authorTimeMs ?? 0
          if (over) continue
          if (cmd === 'page') {
            open = input.id === record.id && atMs === record.atMs
            over = input.id === record.id && atMs > record.atMs
          } else if (cmd === 'op' && open && !ops.some(o => o.opId === input.opId)) ops.push({ ...(input as unknown as PageOp), seq: ops.length + 1, author: authorHex, atMs })
          // The last of them can come after the next page opened.
          else if (cmd === 'keep' && input.pageId === record.id && authorHex === record.host && atMs >= record.atMs) refs.push(input.ref)
        }
      }
      if (!more) break
      cursor = next
    }
    const got = new Map<string, Promise<Frame[]>>()
    const pack = (ref: unknown): Promise<Frame[]> => {
      const key = JSON.stringify(ref)
      let frames = got.get(key)
      if (!frames) got.set(key, frames = store.get(ref).then(bytes => (bytes ? [...split(bytes)] : [])))
      return frames
    }
    const frames = (await Promise.all(refs.map(pack))).flat()
    const first = frames.find(f => f.head.t === 'page')
    if (!first) throw new Error('The contents of this page are not here.')
    const made = new Recording(first.head.page as PageHead, new TextDecoder().decode(await unpack(first.body, Boolean(first.head.gz))))
    await made.fill(ops, frames, pack)
    return made
  }

  private async fill(ops: PageOp[], frames: Frame[], pack: (ref: unknown) => Promise<Frame[]>): Promise<void> {
    this.ops.push(...ops)
    const byAction = new Map<string, Moment[]>()
    for (const frame of frames) {
      const { head, body } = frame
      if (head.t === 'blob') this.downloads.add(frame)
      else if (head.t === 'files') {
        const wanted = new Set(head.hashes as string[])
        for (const f of await pack(head.ref)) if (f.head.t === 'blob' && wanted.has(String(f.head.hash))) this.downloads.add(f)
      } else if (head.t === 'answer') {
        const reply = head.reply as Head
        const answer = { head: reply, body }
        const all = this.answers.get(String(head.key)) ?? []
        all[Number(head.n)] = answer
        this.answers.set(String(head.key), all)
        this.loose.set(String(head.loose), [...(this.loose.get(String(head.loose)) ?? []), answer])
        const reqMeta = head.req as { method?: string; url?: string; writes?: boolean; op?: string | null } | undefined
        if (reqMeta?.url) {
          this.requests.push({
            url: reqMeta.url,
            method: reqMeta.method || 'GET',
            status: typeof reply?.status === 'number' ? reply.status : undefined,
            op: reqMeta.op ?? (typeof head.after === 'string' ? head.after : null),
            // Encode write classification when body isn't stored so exportWorkflowFromLog still detects mutations.
            body: reqMeta.writes && /^(?:POST|PUT|PATCH|DELETE)$/i.test(reqMeta.method || '') ? new TextEncoder().encode('mutation') : null,
          })
        } else if (typeof head.loose === 'string' && /^(?:[A-Z]+\s+https?:\/\/|\S+\s+(?:POST|PUT|PATCH|DELETE)\s+https?:\/\/)/.test(head.loose)) {
          const parts = head.loose.split(' ')
          const method = /^(?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)$/.test(parts[0] ?? '') ? parts[0]! : (parts[1] ?? 'GET')
          const url = parts.find(p => /^https?:\/\//.test(p)) ?? ''
          if (url) {
            this.requests.push({
              url,
              method,
              status: typeof reply?.status === 'number' ? reply.status : undefined,
              op: typeof head.after === 'string' ? head.after : null,
            })
          }
        }
      } else if (head.t === 'part' || head.t.startsWith('ws-')) {
        const after = String(head.after ?? '')
        byAction.set(after, [...(byAction.get(after) ?? []), { atMs: Number(head.at) || 0, frame }])
      }
    }
    // What the site sent by itself comes after the action it came after then.
    const known = new Set(ops.map(o => o.opId))
    this.moments.push(...[...byAction].filter(([id]) => !known.has(id)).flatMap(([, m]) => m))
    for (const op of ops) this.moments.push({ atMs: op.atMs! - this.head.now, op }, ...(byAction.get(op.opId) ?? []))
    // Clocks differ: time only ever goes on.
    let last = 0
    for (const m of this.moments) last = m.atMs = Math.max(last, m.atMs)
  }
}

function* split(bytes: Uint8Array): Generator<Frame> {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  for (let at = 0; at + 4 <= bytes.length; ) {
    const size = view.getUint32(at)
    yield decodeFrame(bytes.subarray(at + 4, at + 4 + size))
    at += 4 + size
  }
}

export interface PlayerHandlers {
  /** The frame to show; the last one is gone. */
  onFrame(element: HTMLIFrameElement): void
  onStep(): void
  onEnd(): void
}

export class Player {
  /** How many actions have happened. */
  step = 0
  playing = false
  speed = 1
  private sandbox: Sandbox | null = null
  private at = 0
  private wanted = 0
  private readonly turns = new Map<string, number>()
  private readonly sockets = new Map<string, { copy: number }>()
  private early = new Map<string, Frame[]>()
  private readonly streams = new Map<string, number>()
  private moving: Promise<void> | null = null
  private wake: (() => void) | null = null
  private closed = false

  constructor(readonly recording: Recording, private readonly on: PlayerHandlers) {}

  private start(): void {
    this.sandbox?.remove()
    for (const m of [this.turns, this.sockets, this.streams, this.early]) m.clear()
    this.at = this.step = 0
    const { head, html, downloads } = this.recording
    const ignore = (): void => {}
    this.sandbox = new Sandbox(head, html, downloads, { send: (h, body) => this.answer(h, body) }, {
      onOp: ignore, onDraft: ignore, onOpen: ignore, onMoved: ignore, onMissed: ignore, onDisorder: ignore, onLost: ignore, onNotice: ignore,
    }, true)
    this.sandbox.allow(false, false)
    this.sandbox.element.dataset.testid = 'recording-frame'
    this.on.onFrame(this.sandbox.element)
  }

  /** What the page asks now, answered with what the hoster's copy got then. */
  private answer(head: Head, body?: Uint8Array): void {
    if (head.t === 'ws-open') {
      const key = String(head.key)
      this.sockets.set(key, { copy: Number(head.copy) })
      for (const f of this.early.get(key) ?? []) this.deliver(f)
      return void this.early.delete(key)
    }
    if (head.id === undefined) return
    const { key, loose } = questionOf(head, body)
    const n = this.turns.get(key) ?? 0
    this.turns.set(key, n + 1)
    const all = this.recording.answers.get(key)
    const found = all?.[n] ?? all?.filter(Boolean).at(-1) ?? this.recording.loose.get(loose)?.at(-1)
    const reply: Head = found ? { ...found.head, t: 'reply', id: head.id } : { t: 'reply', id: head.id, status: 504, error: 'Not in the recording' }
    void this.sandbox!.take({ head: reply, body: found?.body ?? new Uint8Array(0) })
    if (!found?.head.stream) return
    const stream = `${key} ${n}`
    this.streams.set(stream, head.id as number)
    for (const f of this.early.get(stream) ?? []) this.deliver(f)
    this.early.delete(stream)
  }

  private deliver(frame: Frame): void {
    const { head, body } = frame
    const key = head.t === 'part' ? `${head.key} ${head.n}` : String(head.key)
    const id = this.streams.get(key)
    const socket = this.sockets.get(key)
    if (head.t === 'part' ? id === undefined : !socket) return void this.early.set(key, [...(this.early.get(key) ?? []), frame])
    void this.sandbox!.take({ head: { ...head, ...(socket ? { copy: socket.copy } : { id }) }, body })
  }

  private async ready(): Promise<void> {
    await Promise.race([this.sandbox!.sync(), new Promise(r => setTimeout(r, READY_MS))])
  }

  /** To the moment after this many actions. */
  go(step: number): Promise<void> {
    this.wanted = Math.max(0, Math.min(step, this.recording.ops.length))
    this.wake?.()
    return this.moving ??= this.move().finally(() => { this.moving = null })
  }

  /** So many steps on, or back, from where it is heading. */
  by(steps: number): void { void this.go(this.wanted + steps) }

  play(on: boolean): void {
    this.playing = on
    this.wake?.()
    this.on.onStep()
    if (!on) return
    if (this.step >= this.recording.ops.length) this.wanted = 0
    void this.go(this.wanted)
  }

  get jumping(): boolean { return this.wanted !== this.step }

  private async move(): Promise<void> {
    const { moments } = this.recording
    while (!this.closed) {
      if (!this.sandbox || this.wanted < this.step) {
        this.start()
        this.on.onStep()
        await this.ready()
        continue
      }
      const next = moments[this.at]
      const { jumping } = this
      if (!next) {
        if (this.playing) {
          this.playing = false
          this.on.onEnd()
        }
        return
      }
      // What the site sent before the next action belongs to this step.
      if (!jumping && !this.playing && next.op) return
      if (!jumping && this.playing) {
        const gap = Math.min(next.atMs - (moments[this.at - 1]?.atMs ?? 0), PAUSE_MS) / this.speed
        await new Promise<void>(resolve => { this.wake = resolve; setTimeout(resolve, gap) })
        this.wake = null
        if (this.closed || this.wanted < this.step || (!this.playing && this.wanted === this.step)) continue
      }
      this.at++
      if (next.op) {
        this.sandbox.perform([next.op])
        await this.ready()
        this.step++
        this.wanted = Math.max(this.wanted, this.step)
        this.on.onStep()
      } else this.deliver(next.frame!)
    }
  }

  close(): void {
    this.closed = true
    this.wake?.()
    this.sandbox?.remove()
  }
}
