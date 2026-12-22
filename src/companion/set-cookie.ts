// SPDX-License-Identifier: MIT
// Parse an upstream Set-Cookie header, so a session the site rotates through the proxy stays
// valid in the hoster's real browser. Cookies never reach peers.
import type { BrowserCookie } from '../types.js'

export function parseSetCookie(header: string, requestUrl: string): BrowserCookie | null {
  const [pair, ...attrs] = header.split(';')
  const eq = pair.indexOf('=')
  if (eq < 1) return null
  const u = new URL(requestUrl)
  const host = u.hostname.toLowerCase()
  const cookie: BrowserCookie = {
    name: pair.slice(0, eq).trim(),
    value: pair.slice(eq + 1).trim(),
    domain: host,
    path: u.pathname.slice(0, u.pathname.lastIndexOf('/')) || '/',
  }
  let maxAge: number | null = null
  for (const raw of attrs) {
    const i = raw.indexOf('=')
    const name = (i === -1 ? raw : raw.slice(0, i)).trim().toLowerCase()
    const value = i === -1 ? '' : raw.slice(i + 1).trim()
    if (name === 'domain' && value) {
      const domain = value.replace(/^\./, '').toLowerCase()
      if (host !== domain && !host.endsWith('.' + domain)) return null
      cookie.domain = '.' + domain
    } else if (name === 'path' && value.startsWith('/')) cookie.path = value
    else if (name === 'secure') cookie.secure = true
    else if (name === 'httponly') cookie.httpOnly = true
    else if (name === 'samesite') {
      const v = value.toLowerCase()
      if (v === 'strict' || v === 'lax' || v === 'none') cookie.sameSite = (v[0].toUpperCase() + v.slice(1)) as BrowserCookie['sameSite']
    } else if (name === 'max-age' && /^-?\d+$/.test(value)) maxAge = Number(value)
    else if (name === 'expires' && maxAge === null && Number.isFinite(Date.parse(value))) cookie.expires = Math.floor(Date.parse(value) / 1000)
  }
  // An expiry in the past deletes the cookie; Playwright rejects 0 and negatives other than -1.
  if (maxAge !== null) cookie.expires = maxAge <= 0 ? 1 : Math.floor(Date.now() / 1000) + maxAge
  return cookie
}
