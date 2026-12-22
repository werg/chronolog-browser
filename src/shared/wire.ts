// SPDX-License-Identifier: MIT
// One message format for every hop: companion <-> hoster's tab (loopback WebSocket) and tab <-> tab
// (a Chronolog `app:*` peer stream). A frame is [u32 header length][JSON header][raw body].

/** Small, latency-sensitive messages. */
export const LIVE_STREAM = 'app:browser'
/** Pages, scripts, images and responses, so that a big download never delays a keystroke. */
export const BULK_STREAM = 'app:browser-bulk'

export interface Head {
  t: string
  /** Set on the loopback hop only: which member's tab a frame is from or for. '*' is everyone. */
  peer?: string
  [key: string]: unknown
}

export interface Frame { head: Head; body: Uint8Array }

const NONE = new Uint8Array(0)
const PART_BYTES = 200_000
const MAX_FRAME_BYTES = 80 * 1024 * 1024
const encoder = new TextEncoder()
const decoder = new TextDecoder()

export function encodeFrame(head: Head, body: Uint8Array = NONE): Uint8Array {
  const json = encoder.encode(JSON.stringify(head))
  const out = new Uint8Array(4 + json.length + body.length)
  new DataView(out.buffer).setUint32(0, json.length)
  out.set(json, 4)
  out.set(body, 4 + json.length)
  return out
}

export function decodeFrame(bytes: Uint8Array): Frame {
  const size = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(0)
  if (size > bytes.length - 4) throw new Error('truncated frame')
  const head = JSON.parse(decoder.decode(bytes.subarray(4, 4 + size))) as Head
  if (!head || typeof head.t !== 'string') throw new Error('not a frame')
  return { head, body: bytes.subarray(4 + size) }
}

/** Splits a frame into packets a peer stream takes: each has one leading byte, 1 on the last. */
export function* packets(frame: Uint8Array): Generator<Uint8Array> {
  for (let at = 0; at < frame.length; at += PART_BYTES) {
    const part = frame.subarray(at, at + PART_BYTES)
    const out = new Uint8Array(part.length + 1)
    out[0] = at + PART_BYTES >= frame.length ? 1 : 0
    out.set(part, 1)
    yield out
  }
}

/** The receiving end of `packets`. */
export function joiner(maxBytes: number = MAX_FRAME_BYTES): (packet: Uint8Array) => Frame | null {
  let parts: Uint8Array[] = []
  let total = 0
  return packet => {
    parts.push(packet.subarray(1))
    total += packet.length - 1
    if (total > maxBytes) throw new Error('frame too large')
    if (packet[0] !== 1) return null
    const whole = new Uint8Array(total)
    let at = 0
    for (const p of parts) { whole.set(p, at); at += p.length }
    parts = []
    total = 0
    return decodeFrame(whole)
  }
}
