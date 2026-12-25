// SPDX-License-Identifier: MIT
// The hoster's tab reaches this program over loopback, once it has shown the code from the terminal.
import { randomBytes, randomInt, timingSafeEqual } from 'node:crypto'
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

export interface BridgeInfo {
  browser?: string
  url?: string
  roomUrl?: string
}

export interface ExtCanvasFrame {
  id: string
  w: number
  h: number
  dataUrl: string
}

export interface SharedTabPayload {
  url: string
  title?: string
  html?: string
  mirror?: boolean
  viewport?: { w: number; h: number }
  canvasFrames?: ExtCanvasFrame[]
  sessionId?: string
}

export interface ExtHostSnapshot {
  sessionId: string
  seq: number
  hash: string
  ts: number
  url: string
  title: string
  html: string
  viewport?: { w: number; h: number } | null
  scroll?: { x: number; y: number } | null
  canvasFrames?: ExtCanvasFrame[]
}

export interface ExtHostInput {
  seq?: number
  type: 'click' | 'dblclick' | 'contextmenu' | 'type' | 'key' | 'wheel' | 'scroll' | 'navigate' | 'back' | 'forward'
  x?: number
  y?: number
  button?: number
  text?: string
  value?: string
  key?: string
  code?: string
  deltaX?: number
  deltaY?: number
  dx?: number
  dy?: number
  url?: string
  anchor?: Record<string, unknown>
}

interface ExtHostSession {
  sessionId: string
  token: string
  tabId: number
  url: string
  title: string
  viewport: { w: number; h: number } | null
  lastSnapshot: ExtHostSnapshot | null
  inputs: Array<ExtHostInput & { seq: number }>
  nextSeq: number
  stopped: boolean
  roomUrl?: string
}

const MAX_EXTENSION_BODY = 16 * 1024 * 1024
const EXT_ORIGIN = /^(?:chrome-extension|moz-extension|safari-web-extension):\/\/|^http:\/\/(127\.0\.0\.1|localhost)(:|$)/

function safeEqualToken(given: string, expected: string): boolean {
  const a = Buffer.from(given, 'utf8')
  const b = Buffer.from(expected, 'utf8')
  if (!a.length || a.length !== b.length) return false
  return timingSafeEqual(a, b)
}

function readBearerToken(req: http.IncomingMessage): string {
  const auth = String(req.headers.authorization ?? '').trim()
  if (/^bearer\s+/i.test(auth)) return auth.replace(/^bearer\s+/i, '').trim()
  return ''
}

/** Emits `tab` (Tab), `frame` (Frame), `share-tab` (SharedTabPayload), `ext-host-session`, `ext-host-snapshot`, `ext-host-stop`, `gone`, and `locked`. */
export class Bridge extends EventEmitter {
  readonly code: string
  port: number
  private readonly info?: () => BridgeInfo
  private readonly extSessions = new Map<string, ExtHostSession>()
  private readonly server = http.createServer((req, res) => {
    const host = req.headers.host ?? ''
    const origin = req.headers.origin ?? ''
    const okHost = /^(127\.0\.0\.1|localhost)(:\d+)?$/.test(host)
    const okOrigin = !origin || /^https:\/\/|^http:\/\/(127\.0\.0\.1|localhost|[a-z0-9.-]+\.localhost)(:|$)|^(?:chrome-extension|moz-extension|safari-web-extension):\/\//.test(origin)
    const parsedUrl = new URL(req.url ?? '/', 'http://127.0.0.1')
    const pathname = parsedUrl.pathname

    const allowCors = (methods: string): void => {
      if (origin) {
        res.setHeader('access-control-allow-origin', origin)
        res.setHeader('access-control-allow-headers', 'content-type, authorization')
        res.setHeader('vary', 'origin')
      }
      res.setHeader('access-control-allow-methods', methods)
    }

    const readJson = (onDone: (body: Record<string, unknown>) => void): void => {
      const chunks: Buffer[] = []
      let total = 0
      req.on('data', (chunk: Buffer) => {
        total += chunk.length
        if (total <= MAX_EXTENSION_BODY) chunks.push(chunk)
      })
      req.on('end', () => {
        if (total > MAX_EXTENSION_BODY) return void res.writeHead(413).end()
        try {
          const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as Record<string, unknown>
          onDone(parsed && typeof parsed === 'object' ? parsed : {})
        } catch {
          res.writeHead(400).end()
        }
      })
    }

    if (pathname === '/status' && okHost && okOrigin) {
      allowCors('GET, OPTIONS')
      if (req.method === 'OPTIONS') return res.writeHead(204).end()
      if (req.method === 'GET') {
        res.setHeader('content-type', 'application/json')
        // Never exposes the pairing code: only confirms a local companion is ready.
        return res.end(JSON.stringify({ ok: true, running: true, paired: Boolean(this.current), extHostSessions: this.extSessions.size, ...(this.info?.() ?? {}) }))
      }
    }
    if (pathname === '/share-tab' && okHost && (!origin || EXT_ORIGIN.test(origin))) {
      allowCors('POST, OPTIONS')
      if (req.method === 'OPTIONS') return res.writeHead(204).end()
      if (req.method === 'POST') {
        return readJson(body => {
          const payload = body as unknown as SharedTabPayload
          if (!payload?.url || !/^https?:\/\//i.test(payload.url)) return void res.writeHead(400).end()
          this.emit('share-tab', payload)
          res.setHeader('content-type', 'application/json')
          res.end(JSON.stringify({ ok: true }))
        })
      }
    }

    // ---- Zero-Playwright Extension-Native Hosting Endpoints (Authenticated) ----
    if (pathname.startsWith('/v1/ext-host/') && okHost && (!origin || EXT_ORIGIN.test(origin))) {
      allowCors('GET, POST, OPTIONS')
      if (req.method === 'OPTIONS') return res.writeHead(204).end()

      const bearer = readBearerToken(req)
      const normalizedCode = bearer.replace(/\D/g, '')
      const matchesPairingCode = safeEqualToken(bearer, this.code) || (normalizedCode.length === 8 && safeEqualToken(normalizedCode, this.code))

      if (pathname === '/v1/ext-host/session' && req.method === 'POST') {
        if (!matchesPairingCode) {
          res.setHeader('content-type', 'application/json')
          return res.writeHead(401).end(JSON.stringify({ ok: false, error: 'pairing_code_required' }))
        }
        return readJson(body => {
          const url = String(body.url ?? '')
          if (url && !/^https?:\/\//i.test(url)) return void res.writeHead(400).end()
          const sessionId = `ext_${randomBytes(6).toString('hex')}`
          const token = randomBytes(24).toString('base64url')
          const vp = body.viewport && typeof body.viewport === 'object' ? body.viewport as { w: number; h: number } : null
          const session: ExtHostSession = {
            sessionId,
            token,
            tabId: Number(body.tabId) || 0,
            url,
            title: String(body.title ?? ''),
            viewport: vp,
            lastSnapshot: null,
            inputs: [],
            nextSeq: 1,
            stopped: false,
            roomUrl: this.info?.()?.roomUrl,
          }
          this.extSessions.set(sessionId, session)
          this.emit('ext-host-session', { sessionId, tabId: session.tabId, url: session.url, title: session.title, viewport: session.viewport })
          res.setHeader('content-type', 'application/json')
          res.end(JSON.stringify({ ok: true, sessionId, token, ...(session.roomUrl ? { roomUrl: session.roomUrl } : {}), pollIntervalMs: 300 }))
        })
      }

      const authorizeSession = (session: ExtHostSession): boolean => matchesPairingCode || safeEqualToken(bearer, session.token)

      if (pathname === '/v1/ext-host/snapshot' && req.method === 'POST') {
        return readJson(body => {
          const sessionId = String(body.sessionId ?? '')
          const session = this.extSessions.get(sessionId)
          if (!session || session.stopped) return void res.writeHead(404).end()
          if (!authorizeSession(session)) return void res.writeHead(401).end()
          const url = String(body.url ?? session.url)
          if (!/^https?:\/\//i.test(url)) return void res.writeHead(400).end()
          const snap: ExtHostSnapshot = {
            sessionId,
            seq: Number(body.seq) || 0,
            hash: String(body.hash ?? ''),
            ts: Number(body.ts) || Date.now(),
            url,
            title: String(body.title ?? ''),
            html: String(body.html ?? ''),
            viewport: body.viewport && typeof body.viewport === 'object' ? body.viewport as { w: number; h: number } : session.viewport,
            scroll: body.scroll && typeof body.scroll === 'object' ? body.scroll as { x: number; y: number } : null,
            canvasFrames: Array.isArray(body.canvasFrames) ? body.canvasFrames as ExtCanvasFrame[] : [],
          }
          session.url = snap.url
          session.title = snap.title
          session.viewport = snap.viewport ?? session.viewport
          session.lastSnapshot = snap
          this.emit('ext-host-snapshot', snap)
          this.emit('share-tab', {
            url: snap.url,
            title: snap.title,
            html: snap.html,
            mirror: true,
            viewport: snap.viewport ?? undefined,
            canvasFrames: snap.canvasFrames,
            sessionId,
          } satisfies SharedTabPayload)
          const roomUrl = session.roomUrl ?? this.info?.()?.roomUrl
          res.setHeader('content-type', 'application/json')
          res.end(JSON.stringify({ ok: true, ...(roomUrl ? { roomUrl } : {}) }))
        })
      }

      if (pathname === '/v1/ext-host/inputs' && req.method === 'GET') {
        const sessionId = parsedUrl.searchParams.get('sessionId') ?? ''
        const since = Math.max(0, Number(parsedUrl.searchParams.get('since') ?? 0) || 0)
        const session = this.extSessions.get(sessionId)
        if (!session) return res.writeHead(404).end()
        if (!authorizeSession(session)) return res.writeHead(401).end()
        const pending = session.inputs.filter(i => i.seq >= since)
        if (since > 0 && session.inputs.length > 64) {
          session.inputs = session.inputs.filter(i => i.seq >= since)
        }
        const roomUrl = session.roomUrl ?? this.info?.()?.roomUrl
        res.setHeader('content-type', 'application/json')
        return res.end(JSON.stringify({
          ok: true,
          inputs: pending,
          nextSeq: session.nextSeq,
          stopped: session.stopped,
          ...(roomUrl ? { roomUrl } : {}),
        }))
      }

      if (pathname === '/v1/ext-host/stop' && req.method === 'POST') {
        return readJson(body => {
          const sessionId = String(body.sessionId ?? '')
          const reason = String(body.reason ?? 'user-stopped')
          const session = this.extSessions.get(sessionId)
          if (session) {
            if (!authorizeSession(session)) return void res.writeHead(401).end()
            session.stopped = true
            this.extSessions.delete(sessionId)
            this.emit('ext-host-stop', { sessionId, reason })
          }
          res.setHeader('content-type', 'application/json')
          res.end(JSON.stringify({ ok: true }))
        })
      }
    }

    res.writeHead(404).end()
  })
  private readonly wss = new WebSocketServer({ noServer: true, maxPayload: MAX_MESSAGE_BYTES, handleProtocols: p => (p.has(BRIDGE_PROTOCOL) ? BRIDGE_PROTOCOL : false) })
  private origin: string | null = null
  private current: WebSocket | null = null
  private wrong = 0

  constructor({ port, code = createPairingCode(), info }: { port: number; code?: string; info?: () => BridgeInfo }) {
    super()
    this.port = port
    this.code = code
    this.info = info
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

  /** Queues a remote guest input to be executed by an extension-hosted tab (no Playwright). */
  queueExtHostInput(sessionId: string, input: ExtHostInput): number | null {
    const session = this.extSessions.get(sessionId)
    if (!session || session.stopped) return null
    const seq = session.nextSeq++
    session.inputs.push({ ...input, seq })
    if (session.inputs.length > 256) session.inputs.splice(0, session.inputs.length - 256)
    return seq
  }

  /** Stops an active extension-hosted tab session. */
  stopExtHostSession(sessionId: string): boolean {
    const session = this.extSessions.get(sessionId)
    if (!session) return false
    session.stopped = true
    return true
  }

  /** Returns the most recently active extension-hosted session id, if any. */
  activeExtHostSessionId(): string | null {
    for (const [id, s] of [...this.extSessions.entries()].reverse()) {
      if (!s.stopped) return id
    }
    return null
  }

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
