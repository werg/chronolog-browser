// SPDX-License-Identifier: MIT
// SSRF guard for everything the hoster fetches on behalf of peers.
//
// Addresses are checked twice: IP literals before a request starts, and every resolved
// address inside the socket's own DNS lookup. The connection uses exactly the addresses
// that were checked, so a hostname cannot be re-pointed (DNS rebinding) in between.
import dns, { type LookupAddress } from 'node:dns'
import http, { type IncomingMessage } from 'node:http'
import https from 'node:https'
import { BlockList, isIP, type LookupFunction } from 'node:net'
import { Readable } from 'node:stream'
import zlib from 'node:zlib'

export type BlockReason = 'invalid_url' | 'scheme_not_allowed' | 'private_address' | 'denied_origin' | 'credentials_in_url'

export class BlockedDestinationError extends Error {
  readonly code = 'CB_BLOCKED_DESTINATION'
  constructor(readonly reason: BlockReason, detail: string) {
    super(`Blocked destination (${reason}): ${detail}`)
    this.name = 'BlockedDestinationError'
  }
}

export interface NetworkGuardOptions {
  /** Opt out of private-range blocking entirely (`--allow-private-net`). */
  allowPrivate?: boolean
  /** Exact origins that may resolve to private addresses (e.g. a local dev server). */
  allowOrigins?: Iterable<string>
  /** Origins that are always refused, even with allowPrivate (e.g. the hub itself). */
  denyOrigins?: Iterable<string>
  lookupAll?: (hostname: string) => Promise<LookupAddress[]>
}

const BLOCKED = new BlockList()
for (const [net, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16],
  ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
] as const) BLOCKED.addSubnet(net, prefix, 'ipv4')
for (const [net, prefix] of [
  ['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20],
] as const) BLOCKED.addSubnet(net, prefix, 'ipv6')

// Only 2000::/3 is globally routable unicast; loopback, ULA, link-local and multicast lie outside it.
const GLOBAL_V6 = new BlockList()
GLOBAL_V6.addSubnet('2000::', 3, 'ipv6')

function expandV6(address: string): number[] | null {
  let text = address.split('%')[0]
  const dotted = /^(.*:)(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(text)
  if (dotted) {
    const [a, b, c, d] = dotted.slice(2).map(Number)
    text = `${dotted[1]}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`
  }
  const [head, tail] = text.split('::')
  const h = head ? head.split(':') : []
  const t = tail ? tail.split(':') : []
  const fill = text.includes('::') ? 8 - h.length - t.length : 0
  const groups = [...h, ...Array<string>(Math.max(0, fill)).fill('0'), ...t].map(g => parseInt(g, 16))
  return groups.length === 8 && groups.every(n => n >= 0 && n <= 0xffff) ? groups : null
}

/** The IPv4 address inside an IPv4-mapped (::ffff:0:0/96) or NAT64 (64:ff9b::/96) address. */
function embeddedV4(address: string): string | null {
  const g = expandV6(address)
  if (!g) return null
  const mapped = g.slice(0, 5).every(n => n === 0) && g[5] === 0xffff
  const nat64 = g[0] === 0x64 && g[1] === 0xff9b && g.slice(2, 6).every(n => n === 0)
  return mapped || nat64 ? `${g[6] >> 8}.${g[6] & 255}.${g[7] >> 8}.${g[7] & 255}` : null
}

export function isPublicAddress(address: string): boolean {
  const bare = address.replace(/^\[|\]$/g, '')
  const family = isIP(bare)
  if (family === 4) return !BLOCKED.check(bare, 'ipv4')
  if (family === 6) {
    const v4 = embeddedV4(bare)
    if (v4) return !BLOCKED.check(v4, 'ipv4')
    const plain = bare.split('%')[0]
    return GLOBAL_V6.check(plain, 'ipv6') && !BLOCKED.check(plain, 'ipv6')
  }
  return false
}

const HTTP_SCHEMES = new Set(['http:', 'https:'])
const WS_SCHEMES = new Set(['ws:', 'wss:'])

function httpOrigin(u: URL): string {
  return u.origin === 'null' || WS_SCHEMES.has(u.protocol)
    ? `${u.protocol.replace('ws', 'http')}//${u.host}`.toLowerCase()
    : u.origin.toLowerCase()
}

export class NetworkGuard {
  allowPrivate: boolean
  readonly allowOrigins: Set<string>
  readonly denyOrigins: Set<string>
  private readonly lookupAll: (hostname: string) => Promise<LookupAddress[]>
  blocked = 0

  constructor({ allowPrivate = false, allowOrigins = [], denyOrigins = [], lookupAll }: NetworkGuardOptions = {}) {
    this.allowPrivate = allowPrivate
    this.allowOrigins = new Set([...allowOrigins].map(o => httpOrigin(new URL(o))))
    this.denyOrigins = new Set([...denyOrigins].map(o => httpOrigin(new URL(o))))
    this.lookupAll = lookupAll ?? (hostname => dns.promises.lookup(hostname, { all: true, verbatim: true }))
  }

  private refuse(reason: BlockReason, detail: string): never {
    this.blocked++
    throw new BlockedDestinationError(reason, detail)
  }

  private privateAllowed(u: URL): boolean {
    return this.allowPrivate || this.allowOrigins.has(httpOrigin(u))
  }

  /** Synchronous checks: scheme, denied origins, embedded credentials, IP literals and localhost names. */
  checkUrl(raw: string | URL, { websocket = false }: { websocket?: boolean } = {}): URL {
    let u: URL
    try {
      u = new URL(raw)
    } catch {
      return this.refuse('invalid_url', String(raw).slice(0, 120))
    }
    if (!(websocket ? WS_SCHEMES : HTTP_SCHEMES).has(u.protocol)) return this.refuse('scheme_not_allowed', u.protocol)
    if (u.username || u.password) return this.refuse('credentials_in_url', u.host)
    if (this.denyOrigins.has(httpOrigin(u))) return this.refuse('denied_origin', u.host)
    if (!this.privateAllowed(u)) {
      const host = u.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase()
      if (isIP(host) ? !isPublicAddress(host) : host === 'localhost' || host.endsWith('.localhost')) {
        return this.refuse('private_address', u.hostname)
      }
    }
    return u
  }

  /** checkUrl plus DNS resolution, for callers that do not open the socket themselves. */
  async assertAllowed(raw: string | URL, opts: { websocket?: boolean } = {}): Promise<URL> {
    const u = this.checkUrl(raw, opts)
    const host = u.hostname.replace(/^\[|\]$/g, '')
    if (!this.privateAllowed(u) && !isIP(host)) {
      const addresses = await this.lookupAll(host)
      if (!addresses.length || addresses.some(a => !isPublicAddress(a.address))) this.refuse('private_address', u.hostname)
    }
    return u
  }

  async isUrlAllowed(raw: string): Promise<boolean> {
    try {
      await this.assertAllowed(raw, { websocket: /^wss?:/i.test(raw) })
      return true
    } catch {
      return false
    }
  }

  /** A `lookup` for net/tls sockets that only ever yields checked addresses. */
  lookupFor(target: URL): LookupFunction {
    const allowed = this.privateAllowed(target)
    return ((hostname: string, options: { all?: boolean; family?: number | string }, callback: (...args: unknown[]) => void) => {
      this.lookupAll(hostname).then(
        found => {
          const want = options.family === 'IPv4' ? 4 : options.family === 'IPv6' ? 6 : Number(options.family || 0)
          const addresses = want ? found.filter(a => a.family === want) : found
          // One private address among several is treated as hostile rather than filtered out.
          if (!allowed && addresses.some(a => !isPublicAddress(a.address))) {
            this.blocked++
            callback(new BlockedDestinationError('private_address', hostname))
          } else if (!addresses.length) {
            callback(Object.assign(new Error(`No address for ${hostname}`), { code: 'ENOTFOUND' }))
          } else if (options.all) callback(null, addresses)
          else callback(null, addresses[0].address, addresses[0].family)
        },
        (err: unknown) => callback(err),
      )
    }) as unknown as LookupFunction
  }

  /** A fetch-compatible transport that never follows redirects and connects only to checked addresses. */
  readonly fetch: typeof fetch = async (input, init = {}) => {
    const u = this.checkUrl(input instanceof Request ? input.url : input)
    const headers: Record<string, string> = {}
    new Headers(init.headers).forEach((v, k) => { headers[k] = v })
    headers['accept-encoding'] = 'gzip, deflate, br'
    const body = init.body == null ? null : typeof init.body === 'string' ? Buffer.from(init.body) : Buffer.from(init.body as Uint8Array)
    if (body) headers['content-length'] = String(body.byteLength)

    const res = await new Promise<IncomingMessage>((resolve, reject) => {
      const req = (u.protocol === 'https:' ? https : http).request(u, {
        method: init.method ?? 'GET',
        headers,
        lookup: this.lookupFor(u),
        signal: init.signal ?? undefined,
      }, resolve)
      req.on('error', reject)
      req.end(body ?? undefined)
    })

    const outHeaders = new Headers()
    for (let i = 0; i < res.rawHeaders.length; i += 2) {
      try { outHeaders.append(res.rawHeaders[i], res.rawHeaders[i + 1]) } catch { /* invalid upstream header */ }
    }
    const status = res.statusCode ?? 502
    if (status === 204 || status === 205 || status === 304 || init.method === 'HEAD') {
      res.resume()
      return new Response(null, { status, headers: outHeaders })
    }
    let stream: Readable = res
    for (const enc of (outHeaders.get('content-encoding') ?? '').split(',').map(s => s.trim().toLowerCase()).reverse()) {
      const decoder = enc === 'gzip' || enc === 'x-gzip' ? zlib.createGunzip()
        : enc === 'br' ? zlib.createBrotliDecompress()
          : enc === 'deflate' ? zlib.createInflate() : null
      if (!decoder) continue
      const source = stream
      source.on('error', err => decoder.destroy(err))
      decoder.on('close', () => source.destroy())
      stream = source.pipe(decoder)
    }
    return new Response(Readable.toWeb(stream) as unknown as ReadableStream, { status, headers: outHeaders })
  }
}

/** Failures that prove the request never reached the destination, so a write may be retried. */
export function failedBeforeDispatch(err: unknown): boolean {
  const code = (err as { code?: string } | null)?.code
  return ['CB_BLOCKED_DESTINATION', 'ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'EHOSTUNREACH', 'ENETUNREACH',
    'ERR_TLS_CERT_ALTNAME_INVALID', 'DEPTH_ZERO_SELF_SIGNED_CERT', 'SELF_SIGNED_CERT_IN_CHAIN',
    'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'CERT_HAS_EXPIRED'].includes(code ?? '')
}
