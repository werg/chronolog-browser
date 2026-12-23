// SPDX-License-Identifier: MIT
// The browser's only way out: a proxy on this computer that opens connections to checked addresses alone.
// So the guard also covers redirects, and whatever a site's own scripts try while a page loads.
import http, { type IncomingMessage } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { Duplex } from 'node:stream'
import type { NetworkGuard } from './net-guard.js'

export type Failure = 'private-address' | 'no-such-site' | 'unreachable'

export interface GuardProxy {
  readonly server: string
  /** Why the last connection to this address did not come about. */
  failure(url: string): Failure | null
  close(): void
}

const portOf = (u: URL): string => u.port || (/^(?:https|wss):$/.test(u.protocol) ? '443' : '80')
const failureOf = (err: unknown): Failure => {
  const code = (err as { code?: string } | null)?.code
  return code === 'CB_BLOCKED_DESTINATION' ? 'private-address' : code === 'ENOTFOUND' || code === 'EAI_AGAIN' ? 'no-such-site' : 'unreachable'
}

export async function guardProxy(guard: NetworkGuard): Promise<GuardProxy> {
  const failures = new Map<string, Failure>()
  const sockets = new Set<Duplex>()
  const keep = <T extends Duplex>(s: T): T => {
    sockets.add(s)
    s.on('close', () => sockets.delete(s))
    s.on('error', () => s.destroy())
    return s
  }
  const join = (a: Duplex, b: Duplex): void => {
    a.pipe(b).pipe(a)
    a.on('close', () => b.destroy())
    b.on('close', () => a.destroy())
  }
  const open = async (host: string, port: string): Promise<Duplex> => {
    const at = `${host}:${port}`
    try {
      const socket = keep(await guard.connect(host, Number(port)))
      failures.delete(at)
      return socket
    } catch (err) {
      if (failures.size > 1000) failures.clear()
      failures.set(at, failureOf(err))
      throw err
    }
  }
  const headersOf = (req: IncomingMessage): string[] => {
    const out: string[] = []
    for (let i = 0; i < req.rawHeaders.length; i += 2) if (!/^proxy-/i.test(req.rawHeaders[i])) out.push(req.rawHeaders[i], req.rawHeaders[i + 1])
    return out
  }

  const server = http.createServer((req, res) => {
    void (async () => {
      const u = guard.checkUrl(req.url ?? '')
      const socket = await open(u.hostname, portOf(u))
      const out = http.request({ method: req.method, path: u.pathname + u.search, headers: headersOf(req), createConnection: () => socket } as http.RequestOptions, answer => {
        res.writeHead(answer.statusCode ?? 502, answer.statusMessage, answer.rawHeaders)
        answer.pipe(res)
        answer.on('error', () => res.destroy())
      })
      out.on('error', () => res.destroy())
      res.on('close', () => { out.destroy(); socket.destroy() })
      req.pipe(out)
    // An answer from here would look like one from the site.
    })().catch(() => res.destroy())
  })
  server.on('connection', keep)
  server.on('connect', (req: IncomingMessage, client: Duplex, first: Buffer) => {
    const [, host, port] = /^(.*):(\d+)$/.exec(req.url ?? '') ?? []
    open(host ?? '', port ?? '').then(site => {
      client.write('HTTP/1.1 200 Connection established\r\n\r\n')
      site.write(first)
      join(client, site)
    }, () => client.end('HTTP/1.1 502 Bad gateway\r\n\r\n'))
  })
  // WebKit asks for unencrypted WebSockets this way.
  server.on('upgrade', (req: IncomingMessage, client: Duplex, first: Buffer) => {
    void (async () => {
      const u = guard.checkUrl(req.url ?? '', { websocket: true })
      const site = await open(u.hostname, portOf(u))
      const headers = headersOf(req)
      site.write(`GET ${u.pathname}${u.search} HTTP/1.1\r\n${headers.map((h, i) => (i % 2 ? `${h}\r\n` : `${h}: `)).join('')}\r\n`, 'latin1')
      site.write(first)
      join(client, site)
    })().catch(() => client.destroy())
  })
  await new Promise<void>((resolve, reject) => { server.once('error', reject).listen(0, '127.0.0.1', resolve) })
  return {
    server: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    failure: url => { const u = new URL(url); return failures.get(`${u.hostname}:${portOf(u)}`) ?? null },
    close: () => {
      server.close()
      for (const s of sockets) s.destroy()
    },
  }
}
