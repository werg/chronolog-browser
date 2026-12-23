// SPDX-License-Identifier: MIT
// What makes two requests of a page the same one: for the companion, which gives copies the same
// answer, and for a recording, which has to find it again.
import type { Head } from './wire.js'

/** GraphQL sends reads as POST; everything else that is not a GET may change something. */
export function changesSomething({ method, body }: { method: string; body: Uint8Array | null }): boolean {
  if (/^(?:GET|HEAD|OPTIONS)$/i.test(method)) return false
  if (!body?.length || body.length > 1_000_000) return true
  try {
    const parsed = JSON.parse(new TextDecoder().decode(body)) as unknown
    const all = Array.isArray(parsed) ? parsed : [parsed]
    const isQuery = (q: unknown): boolean => {
      const text = (q as { query?: unknown } | null)?.query
      return typeof text === 'string' && /^\s*(?:query\b|\{|fragment\b)/.test(text) && !/\bmutation\b/.test(text)
    }
    return !(all.length && all.every(isQuery))
  } catch {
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
