// SPDX-License-Identifier: MIT
// Peer-to-peer blob swarming across sibling guests in a Chronolog room. Every blob is
// content-addressed by SHA-256(type + '\0' + unpacked), so peers can relay assets safely
// without the hoster uploading large files N times.
import { encodeFrame, joiner, packets, type Frame, type Head } from '../shared/wire.js'
import type { PeerHandle, PeerLinks, PeerStream } from './peers.js'
import { unpack } from './unpack.js'

export interface BlobCache { raw(hash: string): Frame | undefined }

export const MESH_STREAM = 'app:browser-mesh'
const FULL_BYTES = 1024 * 1024
const FETCH_TIMEOUT_MS = 1_800

/** Computes the same content hash the companion uses (`site.ts:pack`). */
export async function blobHashOf(type: string, unpacked: Uint8Array): Promise<string> {
  const head = new TextEncoder().encode(`${type}\0`)
  const all = new Uint8Array(head.length + unpacked.length)
  all.set(head)
  all.set(unpacked, head.length)
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', all))
  return btoa(String.fromCharCode(...digest)).replaceAll('+', '-').replaceAll('/', '_').slice(0, 22)
}

/** Verifies a blob received from a sibling peer before accepting it into `Downloads`. */
export async function verifyPeerBlob(frame: Frame, expectedHash: string): Promise<boolean> {
  if (!globalThis.crypto?.subtle) return false
  try {
    const raw = new Uint8Array(await unpack(frame.body, Boolean(frame.head.gz)))
    return (await blobHashOf(String(frame.head.type ?? ''), raw)) === expectedHash
  } catch {
    return false
  }
}

interface MeshConn {
  stream: PeerStream
  queue: Uint8Array[]
  busy: boolean
}

export class BlobMesh {
  private readonly conns = new Map<string, MeshConn>()
  private readonly waiting = new Map<string, Array<(frame: Frame | null) => void>>()
  private readonly offs = new Set<() => void>()
  private readonly seen = new WeakSet<PeerHandle>()
  private closed = false

  constructor(private readonly links: PeerLinks | null, private readonly downloads: BlobCache) {
    if (!links) return
    const listen = (peer: PeerHandle): void => {
      if (this.seen.has(peer)) return
      this.seen.add(peer)
      this.offs.add(peer.streams.onStream(stream => {
        if (stream.label !== MESH_STREAM) return
        this.attach(peer.peerId, stream)
      }))
    }
    for (const peer of links.peers()) listen(peer)
    this.offs.add(links.onPeer(({ type, peer }) => { if (type === 'connected') listen(peer) }))
  }

  private attach(device: string, stream: PeerStream): MeshConn {
    const existing = this.conns.get(device)
    if (existing && existing.stream.readyState === 'open') return existing
    const conn: MeshConn = { stream, queue: [], busy: false }
    this.conns.set(device, conn)
    const join = joiner()
    void (async () => {
      for await (const pkt of stream.messages(stream.signal)) {
        if (typeof pkt === 'string') continue
        const frame = join(pkt)
        if (frame) this.hear(device, frame)
      }
    })().catch(() => {}).finally(() => {
      if (this.conns.get(device) === conn) this.conns.delete(device)
    })
    return conn
  }

  private send(device: string, head: Head, body?: Uint8Array): boolean {
    if (this.closed) return false
    let conn = this.conns.get(device)
    if (!conn || (conn.stream.readyState !== 'open' && conn.stream.readyState !== 'connecting')) {
      const peer = this.links?.getPeer(device)
      if (!peer?.streams.available) return false
      conn = this.attach(device, peer.streams.open(MESH_STREAM, { ordered: true }))
    }
    conn.queue.push(encodeFrame(head, body))
    void this.pump(conn)
    return true
  }

  private async pump(conn: MeshConn): Promise<void> {
    if (conn.busy) return
    conn.busy = true
    try {
      while (conn.stream.readyState === 'connecting' && !this.closed) await new Promise(r => setTimeout(r, 10))
      while (conn.queue.length && !this.closed) {
        const frame = conn.queue.shift()!
        for (const pkt of packets(frame)) {
          while (conn.stream.bufferedAmount > FULL_BYTES && !this.closed) await new Promise(r => setTimeout(r, 5))
          conn.stream.send(pkt)
        }
      }
    } catch { /* peer closed */ } finally {
      conn.busy = false
    }
  }

  private hear(device: string, frame: Frame): void {
    const { head, body } = frame
    if (head.t === 'mesh-want') {
      const hash = String(head.hash ?? '')
      const stored = this.downloads.raw(hash)
      if (stored) this.send(device, { t: 'mesh-blob', hash, type: stored.head.type, gz: Boolean(stored.head.gz) }, stored.body)
      else this.send(device, { t: 'mesh-miss', hash })
    } else if (head.t === 'mesh-blob' || head.t === 'mesh-miss') {
      const hash = String(head.hash ?? '')
      const list = this.waiting.get(hash)
      if (!list) return
      this.waiting.delete(hash)
      const result: Frame | null = head.t === 'mesh-blob'
        ? { head: { t: 'blob', hash, type: head.type, gz: Boolean(head.gz) }, body }
        : null
      for (const resolve of list) resolve(result)
    }
  }

  /** Requests a SHA-256-verified blob from a sibling peer; returns null on timeout, miss, or bad hash. */
  async fetchFromPeer(device: string, hash: string, timeoutMs = FETCH_TIMEOUT_MS): Promise<Frame | null> {
    if (this.closed || !this.links) return null
    const existing = this.downloads.raw(hash)
    if (existing) return existing
    if (!this.send(device, { t: 'mesh-want', hash })) return null
    const frame = await new Promise<Frame | null>(resolve => {
      const list = this.waiting.get(hash) ?? []
      const done = (f: Frame | null): void => { clearTimeout(timer); resolve(f) }
      const timer = setTimeout(() => {
        const cur = this.waiting.get(hash)
        if (cur) {
          const next = cur.filter(fn => fn !== done)
          if (next.length) this.waiting.set(hash, next)
          else this.waiting.delete(hash)
        }
        resolve(null)
      }, timeoutMs)
      list.push(done)
      this.waiting.set(hash, list)
    })
    if (!frame) return null
    return (await verifyPeerBlob(frame, hash)) ? frame : null
  }

  close(): void {
    this.closed = true
    for (const off of this.offs) off()
    this.offs.clear()
    for (const { stream } of this.conns.values()) try { stream.close() } catch { /* already gone */ }
    this.conns.clear()
    for (const list of this.waiting.values()) for (const resolve of list) resolve(null)
    this.waiting.clear()
  }
}
