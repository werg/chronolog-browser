// SPDX-License-Identifier: MIT
// A member's tab loads a file from the site by itself, which spares the hoster the upload. Of a file that
// has to be rewritten the hoster sends only the changes. What comes out has to be the very file the
// hoster has, or the hoster sends it.
import { applyChanges, type Changes } from '../shared/changes.js'
import type { Frame } from '../shared/wire.js'
import { unpack } from './unpack.js'

/** The site has to go on sending, or the hoster's copy is faster. */
const QUIET_MS = 5_000
const HERE = /^(?:localhost|127\.0\.0\.1|\[::1\])$/

/** Nobody can make this tab knock on doors in its own network. */
export function mayLoad(address: string, app: { protocol: string; hostname: string }): boolean {
  let url: URL
  try { url = new URL(address) } catch { return false }
  if (url.username || url.password || !(url.protocol === 'https:' || (url.protocol === 'http:' && app.protocol === 'http:'))) return false
  if (HERE.test(app.hostname)) return true
  const host = url.hostname.replace(/\.$/, '')
  return host.includes('.') && !/^[\d.]+$|:|\.(?:local|localhost|internal|lan|home|home\.arpa)$/i.test(host)
}

/** As the companion names files: by their type and contents. */
async function nameOf(type: string, bytes: Uint8Array): Promise<string> {
  const head = new TextEncoder().encode(`${type}\0`)
  const all = new Uint8Array(head.length + bytes.length)
  all.set(head)
  all.set(bytes, head.length)
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', all))
  return btoa(String.fromCharCode(...hash)).replaceAll('+', '-').replaceAll('/', '_').slice(0, 22)
}

/** The file, or whether the site let this tab read what it has there, which was another one. */
export async function loadOpen({ head: { hash, type, url, size, changed }, body }: Frame): Promise<Uint8Array | boolean> {
  const address = String(url)
  if (!mayLoad(address, location) || !globalThis.crypto?.subtle) return false
  const stop = new AbortController()
  let read = false
  let quiet: ReturnType<typeof setTimeout> | undefined
  const heard = (): void => { clearTimeout(quiet); quiet = setTimeout(() => stop.abort(), QUIET_MS) }
  try {
    heard()
    const res = await fetch(address, { mode: 'cors', credentials: 'omit', referrerPolicy: 'no-referrer', signal: stop.signal })
    if (res.status !== 200 || !res.body) return false
    read = true
    const bytes = new Uint8Array(Number(size))
    let at = 0
    const reader = res.body.getReader()
    for (;;) {
      heard()
      const { done, value } = await reader.read()
      if (done) break
      if (at + value.length > bytes.length) return read
      bytes.set(value, at)
      at += value.length
    }
    if (at !== bytes.length) return read
    const file = changed ? new TextEncoder().encode(applyChanges(new TextDecoder().decode(bytes), JSON.parse(new TextDecoder().decode(await unpack(body, true))) as Changes)) : bytes
    return (await nameOf(String(type), file)) === hash ? file : read
  } catch { return read } finally {
    clearTimeout(quiet)
    stop.abort()
  }
}
