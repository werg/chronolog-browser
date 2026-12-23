// SPDX-License-Identifier: MIT
// Direct links between the members' tabs: Chronolog's own peer mesh, through its `app:*` streams.
import { BULK_STREAM, LIVE_STREAM, encodeFrame, joiner, packets, type Frame, type Head } from '../shared/wire.js'

/** `attachment.rtc` of a Tendriller page has this shape. */
export interface PeerLinks {
  peers(): readonly PeerHandle[]
  getPeer(device: string, session?: string): PeerHandle | undefined | null
  onPeer(listener: (event: { type: string; peer: PeerHandle }) => void): () => void
  connect(device: string, session?: string): Promise<unknown>
  release?(device: string, session?: string): unknown
}

export interface PeerHandle {
  readonly peerId: string
  readonly peerSession?: string | null
  readonly streams: {
    readonly available: boolean
    open(label: string, options?: { ordered?: boolean }): PeerStream
    onStream(listener: (stream: PeerStream) => void): () => void
  }
}

export interface PeerStream {
  readonly label: string
  readonly readyState: string
  readonly bufferedAmount: number
  readonly signal: AbortSignal
  send(data: Uint8Array): void
  messages(signal?: AbortSignal): AsyncIterable<Uint8Array | string>
  close(): void
}

const FULL_BYTES = 1024 * 1024
/** What a tab may ask while its answers wait: past this, it is cut off. */
const MAX_WAITING_BYTES = 256 * 1024 * 1024
const BULK = new Set(['blob', 'offer', 'drop', 'page', 'reply', 'part'])

/** Both streams to one tab, as one ordered-per-stream frame channel. */
export class PeerChannel {
  sentBytes = 0
  receivedBytes = 0
  onclose: (() => void) | null = null
  private readonly streams = new Map<string, PeerStream>()
  private readonly queues = new Map<string, { frames: Uint8Array[]; bytes: number; busy: boolean }>()
  private closed = false

  constructor(readonly device: string, readonly session: string | null, private readonly onFrame: (frame: Frame) => void) {}

  add(stream: PeerStream): void {
    this.streams.set(stream.label, stream)
    const join = joiner()
    void (async () => {
      for await (const packet of stream.messages(stream.signal)) {
        if (typeof packet === 'string') continue
        this.receivedBytes += packet.length
        const frame = join(packet)
        if (frame) this.onFrame(frame)
      }
    })().catch(() => {}).finally(() => this.close())
    void this.pump(stream.label)
  }

  get open(): boolean { return !this.closed && this.streams.size === 2 }

  send(head: Head, body?: Uint8Array): void { this.sendRaw(BULK.has(head.t) || (body?.length ?? 0) > 16_000 ? BULK_STREAM : LIVE_STREAM, encodeFrame(head, body)) }

  private sendRaw(label: string, frame: Uint8Array): void {
    if (this.closed) return
    let q = this.queues.get(label)
    if (!q) this.queues.set(label, q = { frames: [], bytes: 0, busy: false })
    q.frames.push(frame)
    q.bytes += frame.length
    if (q.bytes > MAX_WAITING_BYTES) return this.close()
    void this.pump(label)
  }

  private async pump(label: string): Promise<void> {
    const q = this.queues.get(label)
    const stream = this.streams.get(label)
    if (!q || !stream || q.busy) return
    q.busy = true
    try {
      while (stream.readyState === 'connecting' && !this.closed) await new Promise(r => setTimeout(r, 10))
      while (q.frames.length && !this.closed) {
        const frame = q.frames.shift()!
        for (const packet of packets(frame)) {
          while (stream.bufferedAmount > FULL_BYTES && !this.closed) await new Promise(r => setTimeout(r, 5))
          stream.send(packet)
          this.sentBytes += packet.length
        }
        q.bytes -= frame.length
      }
    } catch {
      this.close()
    } finally {
      q.busy = false
    }
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    for (const s of this.streams.values()) try { s.close() } catch { /* already gone */ }
    this.onclose?.()
  }
}

/** The hoster's end: hears every tab that opens the browser's streams to this one. */
export function acceptChannels(links: PeerLinks, onChannel: (channel: PeerChannel) => ((frame: Frame) => void)): () => void {
  const offs = new Set<() => void>()
  const seen = new WeakSet<PeerHandle>()
  const listen = (peer: PeerHandle): void => {
    if (seen.has(peer)) return
    seen.add(peer)
    const pairs = new Map<string, PeerStream>()
    offs.add(peer.streams.onStream(stream => {
      if (stream.label !== LIVE_STREAM && stream.label !== BULK_STREAM) return
      // What is left of an attempt that was given up
      for (const [label, s] of pairs) if (s.readyState !== 'open' && s.readyState !== 'connecting') pairs.delete(label)
      pairs.set(stream.label, stream)
      if (pairs.size < 2) return
      let hear: (frame: Frame) => void = () => {}
      const channel = new PeerChannel(peer.peerId, peer.peerSession ?? null, f => hear(f))
      hear = onChannel(channel)
      for (const s of pairs.values()) channel.add(s)
      pairs.clear()
      // Links only one side asks for do not last.
      void links.connect(peer.peerId, peer.peerSession ?? undefined).catch(() => {})
    }))
  }
  for (const peer of links.peers()) listen(peer)
  offs.add(links.onPeer(({ type, peer }) => { if (type === 'connected') listen(peer) }))
  return () => { for (const off of offs) off() }
}

/** Longer than a link takes, unless the other tab is gone. */
const CONNECT_MS = 10_000

/** A member's end: links to the hoster's tab. Rejects when no direct connection can be made. */
export async function openChannel(links: PeerLinks, device: string, session: string | null, onFrame: (frame: Frame) => void): Promise<PeerChannel> {
  if (!links.getPeer(device, session ?? undefined)) {
    let timer: ReturnType<typeof setTimeout>
    const late = new Promise<never>((_, no) => { timer = setTimeout(() => no(new Error('No direct connection')), CONNECT_MS) })
    await Promise.race([links.connect(device, session ?? undefined), late]).finally(() => clearTimeout(timer))
  }
  const peer = links.getPeer(device, session ?? undefined)
  if (!peer?.streams.available) throw new Error('No direct connection')
  const channel = new PeerChannel(device, session, onFrame)
  for (const label of [LIVE_STREAM, BULK_STREAM]) channel.add(peer.streams.open(label, { ordered: true }))
  return channel
}
