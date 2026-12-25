// SPDX-License-Identifier: MIT
// What makes two requests of a page the same one: for the companion, which gives copies the same
// answer, and for a recording, which has to find it again.
import type { Head } from './wire.js'

/** GraphQL sends reads as POST; everything else that is not a GET may change something. */
export function changesSomething({ method, body }: { method: string; body: Uint8Array | null }): boolean {
  if (/^(?:GET|HEAD|OPTIONS)$/i.test(method)) return false
  if (!body?.length || body.length > 1_000_000) return true
  const raw = new TextDecoder().decode(body)
  const isQueryText = (text: unknown): boolean => typeof text === 'string' && /^\s*(?:query\b|\{|fragment\b)/.test(text) && !/\bmutation\b/.test(text)
  try {
    const parsed = JSON.parse(raw) as unknown
    const all = Array.isArray(parsed) ? parsed : [parsed]
    return !(all.length && all.every(q => isQueryText((q as { query?: unknown } | null)?.query)))
  } catch {
    // Some social/travel sites send GraphQL queries as application/x-www-form-urlencoded.
    if (raw.includes('query=') && !raw.includes('mutation')) {
      try {
        const params = new URLSearchParams(raw)
        const q = params.get('query')
        if (q && isQueryText(q)) return false
      } catch { /* treat as write */ }
    }
    return true
  }
}

/** Tells bodies apart (cyrb53). Not for anything that needs a real hash. */
export function digest(bytes: Uint8Array): string {
  let a = 0xdeadbeef
  let b = 0x41c6ce57
  for (const byte of bytes) {
    a = Math.imul(a ^ byte, 2654435761)
    b = Math.imul(b ^ byte, 1597334677)
  }
  a = Math.imul(a ^ (a >>> 16), 2246822507) ^ Math.imul(b ^ (b >>> 13), 3266489909)
  b = Math.imul(b ^ (b >>> 16), 2246822507) ^ Math.imul(a ^ (a >>> 13), 3266489909)
  return (4294967296 * (2097151 & b) + (a >>> 0)).toString(36)
}

/** What a submission is about, where a site sends all of them to one address. */
function subjectOf(url: string, body: Uint8Array | undefined): string {
  const inUrl = /[?&](?:operationName|opname|operation)=([^&#]+)/i.exec(url)?.[1]
  if (inUrl) return inUrl
  if (!body?.length || body.length > 1_000_000) return ''
  try {
    const parsed = JSON.parse(new TextDecoder().decode(body)) as unknown
    return (Array.isArray(parsed) ? parsed : [parsed]).map(q => String((q as { operationName?: unknown } | null)?.operationName ?? '')).join().slice(0, 200)
  } catch { return '' }
}

/** Which of `others` was most likely sent for the same reason. Ids and times in them differ between copies. */
export function nearest(sent: string, others: string[]): number {
  const partsOf = (text: string): Set<string> => new Set(text.split(/[&,;{}[\]"\s]+/).filter(Boolean))
  const mine = partsOf(sent)
  let best = -1
  let most = -1
  for (const [i, other] of others.entries()) {
    if (other === sent) return i
    const theirs = partsOf(other)
    const same = [...theirs].filter(p => mine.has(p)).length / Math.max(1, mine.size, theirs.size)
    if (same > most) [best, most] = [i, same]
  }
  return best
}

/** What a copy asked for, and the size of the window it did that in. */
export interface Asked { text: string; view: number[] }

const NUMBER = /\d+(?:\.\d+)?/g
/** Recognizes URLs that differ only by responsive image size or pixel density (e.g. 1x vs 2x Retina thumbnails). */
const IMG_VARIANT_RE = /([?&](?:w|h|width|height|dpr|scale|s|size|quality|q)=)\d+(?:\.\d+)?|(=[whs]\d+(?:-[whs]\d+)*(?:-[a-z0-9]+)*)(?=$|[?#&/])|(\/(?:w|h|dpr)_\d+(?:\.\d+)?(?:,(?:w|h|dpr|c|f|q)_[^/,]+)*\/)/gi

/** Whether two image/asset URLs point to the same logical image at different DPR or display widths. */
export function sameImageVariant(a: string, b: string): boolean {
  if (a === b) return true
  const norm = (u: string): string => u.replace(IMG_VARIANT_RE, (_, p1, p2, p3) => (p1 ? `${p1}#` : p2 ? '=# ' : p3 ? '/#/' : '#'))
  const na = norm(a)
  return na !== a && na === norm(b)
}

/** Whether two copies ask for the same, and only the size of their windows, DPR, or the moment differs, which many sites put into the address. */
export function sameButWindow(a: Asked, b: Asked): boolean {
  if (sameImageVariant(a.text, b.text)) return true
  if (a.text.replace(NUMBER, '#') !== b.text.replace(NUMBER, '#')) return false
  const [one, two] = [a, b].map(q => q.text.match(NUMBER) ?? [])
  const sizes = a.view.map((size, i) => [size, b.view[i]])
  const told = sizes.some(([m, n]) => one.some((x, i) => Number(x) === m && Number(two[i]) === n))
  return one.every((x, i) => {
    const y = two[i]
    if (x === y) return true
    const [m, n] = [Number(x), Number(y)]
    if (/^\d{13}$/.test(x) && /^\d{13}$/.test(y)) return Math.abs(m - n) < 60_000
    // A part of the window, as what a side bar leaves of it; or something worked out from its size, as how much of a map fits.
    return told && (sizes.some(([w, v]) => w - m === v - n && w >= m && w - m <= 200) || (/\.\d{3}/.test(x) && /\.\d{3}/.test(y)))
  })
}

export interface Question { /** The same question again is another turn of this. */ key: string; /** Where its body was left out. */ loose: string; writes: boolean }

/** What a copy asks for. Submissions are told apart by the action behind them: their bodies differ between copies, and may hold secrets. */
export function questionOf(head: Head, body: Uint8Array | undefined): Question {
  const url = String(head.url)
  if (head.t === 'asset') return { key: `asset ${head.kind} ${url}`, loose: `asset ${url}`, writes: false }
  if (head.t === 'document') return { key: `document ${url} ${head.inline ? digest(body ?? new Uint8Array(0)) : ''}`, loose: `document ${url}`, writes: false }
  const method = String(head.method ?? 'GET').toUpperCase()
  const path = url.split('?')[0]
  if (changesSomething({ method, body: body ?? null })) return { key: `${head.op ?? ''} ${method} ${path} ${head.op ? Number(head.k) || 0 : subjectOf(url, body)}`, loose: `${head.op ?? ''} ${method} ${path}`, writes: true }
  return { key: `${method} ${url} ${body?.length ? digest(body) : ''}`, loose: `${method} ${path}`, writes: false }
}
