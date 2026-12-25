// SPDX-License-Identifier: MIT
// The hoster's tab: connected to the companion program on the same computer, it passes frames
// between that and the other members' tabs, and checks who may ask for what.
import { decodeFrame, encodeFrame, type Frame, type Head } from '../shared/wire.js'
import type { PeerChannel } from './peers.js'

const PROTOCOL = 'chronolog-browser.v2'
/** What a member's tab may send on to the companion. Taking everyone elsewhere and submitting also need a controller's seat. */
const ALLOWED = new Set(['hello', 'asset', 'fetch', 'document', 'cookie', 'ws-open', 'ws-send', 'ws-close', 'open', 'travel', 'tab-open', 'tab-switch', 'tab-close', 'mirror-input', 'alone', 'hide', 'got', 'need'])
const NEEDS_SEAT = (head: Head): boolean => ((head.t === 'open' || head.t === 'travel') && !head.alone) || head.t === 'tab-open' || head.t === 'tab-switch' || head.t === 'tab-close' || head.t === 'mirror-input'
  || head.t === 'cookie' || head.t === 'hide' || (head.t === 'fetch' && !/^(?:GET|HEAD)$/i.test(String(head.method)))
  || (head.t === 'ws-send' && Boolean(head.op))

export interface HostHandlers {
  /** A frame for this tab's own copy. */
  onFrame(frame: Frame): void
  /** Letters being typed, or word that the log has something new. */
  onLive(from: PeerChannel, frame: Frame): void
  onClose(reason: string): void
  /** A member's tab is no longer linked. */
  onLeft(device: string): void
  mayAct(device: string): boolean
  isMember(device: string): boolean
  /** An entry for what is not recorded. Returns what to answer. */
  onDo(device: string, head: Head): Head[]
  /** What a member's copy shows. */
  onSum(from: PeerChannel, head: Head): void
}

export class HostLink {
  private readonly members = new Map<string, PeerChannel>()
  private nextMember = 1

  private constructor(private readonly ws: WebSocket, private readonly device: string, private readonly on: HostHandlers) {}

  static connect(url: string, code: string, device: string, on: HostHandlers): Promise<HostLink> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(url, PROTOCOL)
      ws.binaryType = 'arraybuffer'
      let link: HostLink | null = null
      ws.onopen = () => ws.send(JSON.stringify({ code, device }))
      ws.onmessage = ({ data }) => {
        if (typeof data === 'string') {
          if (data === 'paired') resolve(link = new HostLink(ws, device, on))
        } else link?.fromCompanion(decodeFrame(new Uint8Array(data as ArrayBuffer)))
      }
      ws.onclose = ev => {
        if (link) {
          for (const m of link.members.values()) m.close()
          return on.onClose(ev.code === 1000 ? '' : 'Your companion program disconnected.')
        }
        reject(new Error(ev.code === 4401 ? 'That code is not right. Check the one your terminal shows.'
          : 'Could not reach the companion on this computer. Is the command still running? Your browser may also have asked for permission to connect.'))
      }
    })
  }

  /** From this tab's own copy, or a control of the hoster. */
  send(head: Head, body?: Uint8Array): void { this.pass({ ...head, peer: '', author: this.device }, body) }

  private pass(head: Head, body?: Uint8Array): void { if (this.ws.readyState === 1) this.ws.send(encodeFrame(head, body) as Uint8Array<ArrayBuffer>) }

  private fromCompanion({ head, body }: Frame): void {
    const { peer, ...rest } = head
    if (!peer) return this.on.onFrame({ head: rest as Head, body })
    this.members.get(peer)?.send(rest as Head, body)
  }

  /** A member's tab linked to this one. Returns what hears its frames. */
  welcome(channel: PeerChannel): (frame: Frame) => void {
    const peer = `m${this.nextMember++}`
    this.members.set(peer, channel)
    channel.onclose = () => {
      this.members.delete(peer)
      this.pass({ t: 'bye', peer })
      if (![...this.members.values()].some(m => m.device === channel.device)) this.on.onLeft(channel.device)
    }
    return frame => {
      const { head, body } = frame
      if (head.t === 'do') return this.on.onDo(channel.device, head).forEach(h => channel.send(h))
      if (!this.on.isMember(channel.device)) return
      if (head.t === 'poke' || (head.t === 'draft' && this.on.mayAct(channel.device))) return this.on.onLive(channel, frame)
      // Who points or asks is what the link proves, too.
      if (head.t === 'here') return head.gather && !this.on.mayAct(channel.device) ? undefined : this.on.onLive(channel, { head: { ...head, by: channel.device, gone: undefined }, body })
      if (head.t === 'sum') return this.on.onSum(channel, head)
      if (!ALLOWED.has(head.t)) return
      if (NEEDS_SEAT(head) && !this.on.mayAct(channel.device)) {
        if (head.id !== undefined) channel.send({ t: 'reply', id: head.id, status: 403, error: 'Watching only' })
        return
      }
      // Who asks is what the link proves, whatever the frame says.
      this.pass({ ...head, peer, author: channel.device }, body)
    }
  }

  /** To every member's tab. One that is not let in yet hears only that there is something new. */
  broadcast(head: Head, except?: PeerChannel): void { for (const m of this.members.values()) if (m !== except && (head.t === 'poke' || this.on.isMember(m.device))) m.send(head) }

  close(): void { this.ws.close(1000) }
}
