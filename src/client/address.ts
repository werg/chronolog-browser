// SPDX-License-Identifier: MIT
// What people type where an address goes, and the command that starts sharing.

/** Where an address bar leads: to an address, or to a search for what was typed. `search` has %s for the words. */
export function toAddress(typed: string, search: string): string {
  const text = typed.trim()
  if (/^https?:\/\/\S+$/i.test(text)) return text
  const [, host = '', port = ''] = /^([^\s/?#:@]+)(:\d{1,5})?(?:[/?#]\S*)?$/.exec(text) ?? []
  const local = host === 'localhost' || /^\d{1,3}(?:\.\d{1,3}){3}$/.test(host)
  const named = /^(?:[\p{L}\p{N}_-]+\.)+(?:\p{L}{2,}|xn--[a-z0-9-]+)$/iu.test(host)
  if (local) return `http://${text}`
  if (named || (host && port)) return `https://${text}`
  return search.replace('%s', () => encodeURIComponent(text))
}

export type SignIn = 'none' | 'read-only' | 'interactive'
/** The address in a command that stands for whichever site is to be shared. */
export const EXAMPLE = 'https://example.com'

/** The command for a site, to be pasted into any shell. Null while there is no address in what was typed. */
export function shareCommand(command: string, typed: string, signIn: SignIn): string | null {
  const address = toAddress(typed, '')
  if (!URL.canParse(address)) return null
  const url = new URL(address)
  // Double quotes hold in every shell, once what they still let through is gone.
  const quoted = (s: string): string => `"${s.replace(/["$`\\!]/g, c => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)}"`
  const site = /[^\w@%+=:,./-]/.test(url.href) ? quoted(url.href) : url.href
  const made = command.replace(EXAMPLE, () => site)
  if (signIn === 'none') return made
  // Many sites live at www. and send people there.
  const twin = url.hostname.startsWith('www.') ? url.origin.replace('//www.', '//') : url.hostname.split('.').length === 2 ? url.origin.replace('//', '//www.') : null
  return `${made} --allow-creds ${quoted([url.origin, twin].filter(Boolean).map(o => `${o}=${signIn}`).join(','))} --profile`
}

/** Builds a `tendril://share?...` 1-click launch URI for the browser view. */
export function shareUri(typed: string, signIn: SignIn, port = 4174): string | null {
  const address = toAddress(typed, '')
  if (!URL.canParse(address)) return null
  const url = new URL(address)
  if (!/^https?:$/.test(url.protocol)) return null
  const params = new URLSearchParams({ url: url.href })
  if (signIn !== 'none') {
    params.set('creds', signIn)
    params.set('profile', '1')
  }
  if (port !== 4174 && Number.isInteger(port) && port >= 1024 && port <= 65535) params.set('port', String(port))
  return `tendril://share?${params.toString()}`
}

/**
 * Whether two copies of a page that took on these addresses show something else. Maps write their
 * middle into it, and that differs a little between windows of different sizes.
 */
export function apart(a: string, b: string): boolean {
  if (a === b) return false
  const NUMBER = /-?\d+(?:\.\d+)?/g
  const [x, y] = [a, b].map(u => u.match(NUMBER) ?? [])
  if (a.replace(NUMBER, '#') !== b.replace(NUMBER, '#') || x!.length !== y!.length) return true
  // Only what is written with decimals is a place; the rest are names and counts.
  return x!.some((n, i) => n !== y![i] && !(n.includes('.') && y![i]!.includes('.') && Math.abs(Number(n) - Number(y![i])) < 0.002))
}

/** How far a map is zoomed in, where it writes that into the address: `@38.7,-9.1,15z`, `#map=15/38.7/-9.1`, `#15.2/38.7/-9.1`. */
export function zoomOf(url: string): number | null {
  const found = /@-?\d+\.\d+,-?\d+\.\d+,(\d+(?:\.\d+)?)z/.exec(url) ?? /[#&?](?:map=)?(\d+(?:\.\d+)?)\/-?\d+\.\d+\/-?\d+\.\d+/.exec(url)
  return found ? Number(found[1]) : null
}
