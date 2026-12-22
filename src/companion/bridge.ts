// SPDX-License-Identifier: MIT
// The hoster's tab reaches this program over loopback, once it has shown the code from the terminal.
import { randomInt, timingSafeEqual } from 'node:crypto'
import { EventEmitter } from 'node:events'
import http from 'node:http'
import { WebSocketServer, type WebSocket } from 'ws'
import { decodeFrame, type Frame } from '../shared/wire.js'

export const BRIDGE_PROTOCOL = 'chronolog-browser.v2'
const MAX_MESSAGE_BYTES = 64 * 1024 * 1024
const MAX_WRONG_CODES = 10

/** Eight digits: guessed at most ten times before the bridge closes. */
export const createPairingCode = (): string => String(randomInt(0, 100_000_000)).padStart(8, '0')

export interface Tab { device: string; origin: string }

/** Emits `tab` (Tab), `frame` (Frame), `gone`, and `locked`. One tab at a time; the first fixes the page's origin. */
export class Bridge extends EventEmitter {
  readonly code: string
  port: number
  private readonly server = http.createServer((_req, res) => res.writeHead(404).end())
  private readonly wss = new WebSocketServer({ noServer: true, maxPayload: MAX_MESSAGE_BYTES, handleProtocols: p => (p.has(BRIDGE_PROTOCOL) ? BRIDGE_PROTOCOL : false) })
  private origin: string | null = null
  private current: WebSocket | null = null
  private wrong = 0

  constructor({ port, code = createPairingCode() }: { port: number; code?: string }) {
    super()
    this.port = port
    this.code = code
    this.server.on('upgrade', (req, socket, head) => {
      const origin = req.headers.origin ?? ''
      const refuse = (status: string): void => { socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`) }
      socket.on('error', () => socket.destroy())
      if (!/^(127\.0\.0\.1|localhost)(:\d+)?$/.test(req.headers.host ?? '')) return refuse('421 Misdirected Request')
      if (!/^https:\/\/|^http:\/\/(127\.0\.0\.1|localhost|[a-z0-9.-]+\.localhost)(:|$)/.test(origin)) return refuse('403 Forbidden')
      if (this.origin && this.origin !== origin) return refuse('403 Forbidden')
      if (this.wrong >= MAX_WRONG_CODES) return refuse('429 Too Many Requests')
      this.wss.handleUpgrade(req, socket, head, ws => this.pair(ws, origin))
    })
  }

  private pair(ws: WebSocket, origin: string): void {
    const deadline = setTimeout(() => ws.close(4408, 'pairing timeout'), 10_000)
    ws.on('error', () => ws.terminate())
    ws.on('close', () => {
      clearTimeout(deadline)
      if (this.current !== ws) return
      this.current = null
      this.emit('gone')
    })
    ws.once('message', raw => {
      clearTimeout(deadline)
      let msg: { code?: unknown; device?: unknown } = {}
      try { msg = JSON.parse(raw.toString()) as typeof msg } catch { /* refused below */ }
      const given = Buffer.from(String(msg.code ?? '').replace(/\D/g, '').padEnd(8).slice(0, 8))
      if (!timingSafeEqual(given, Buffer.from(this.code)) || typeof msg.device !== 'string') {
        if (++this.wrong >= MAX_WRONG_CODES) this.emit('locked')
        return ws.close(4401, 'wrong code')
      }
      this.wrong = 0
      this.origin = origin
      this.current?.close(4409, 'another tab took over')
      this.current = ws
      ws.on('message', data => {
        let frame: Frame
        try { frame = decodeFrame(new Uint8Array(data as Buffer)) } catch { return }
        this.emit('frame', frame)
      })
      ws.send('paired')
      this.emit('tab', { device: msg.device, origin } satisfies Tab)
    })
  }

  send(bytes: Uint8Array): void { if (this.current?.readyState === 1) this.current.send(bytes) }

  async start(): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      this.server.once('error', reject)
      this.server.listen(this.port, '127.0.0.1', resolve)
    })
    this.port = (this.server.address() as { port: number }).port
  }

  async close(): Promise<void> {
    for (const ws of this.wss.clients) ws.terminate()
    this.server.closeAllConnections()
    await new Promise<void>(resolve => this.server.close(() => resolve()))
  }
}
