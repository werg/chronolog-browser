// SPDX-License-Identifier: MIT
// What the person sharing wants to find again next time: what was taken off a site, and how they answer cookie boxes.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import type { Hide } from '../types.js'

/** Per site: what every page of it can bear. */
const MAX_HIDES = 20
interface Stored { refuseCookies: boolean; sites: Record<string, Array<{ selector: string; label: string }>> }

/** A selector and nothing else: it ends up in a style sheet. */
export const isSelector = (s: unknown): s is string => typeof s === 'string' && s.trim().length > 0 && s.length <= 400 && !/[{}<]/.test(s)

export class Kept {
  private readonly sites = new Map<string, Hide[]>()
  refuseCookies = false

  /** Without a file it lasts as long as this runs. */
  constructor(private readonly file: string | null) {
    const { refuseCookies, sites } = this.read()
    this.refuseCookies = refuseCookies
    for (const [origin, hides] of Object.entries(sites)) this.sites.set(origin, hides.map(h => ({ ...h, by: '' })))
  }

  hides(origin: string): Hide[] { return this.sites.get(origin) ?? [] }

  /** False where there is no more room. */
  take(origin: string, hide: Hide): boolean {
    const others = this.hides(origin).filter(h => h.selector !== hide.selector)
    if (others.length >= MAX_HIDES) return false
    this.sites.set(origin, [...others, hide])
    this.write(origin)
    return true
  }

  putBack(origin: string, selector: string): void {
    const now = this.hides(origin)
    const left = now.filter(h => h.selector !== selector)
    if (left.length === now.length) return
    this.sites.set(origin, left)
    this.write(origin)
  }

  setRefuse(on: boolean): void {
    this.refuseCookies = on
    this.write()
  }

  private read(): Stored {
    const found: Stored = { refuseCookies: false, sites: {} }
    if (!this.file) return found
    let raw: Partial<Stored> | null
    try { raw = JSON.parse(readFileSync(this.file, 'utf8')) as Partial<Stored> | null } catch { return found }
    found.refuseCookies = raw?.refuseCookies === true
    for (const [origin, hides] of Object.entries(raw?.sites ?? {})) {
      if (!Array.isArray(hides)) continue
      found.sites[origin] = hides.filter(h => isSelector(h?.selector)).slice(0, MAX_HIDES).map(h => ({ selector: h.selector, label: String(h.label ?? '').slice(0, 80) }))
    }
    return found
  }

  /** Another share may run on this computer: only what changed here is changed there. */
  private write(origin?: string): void {
    if (!this.file) return
    const stored = this.read()
    if (origin === undefined) stored.refuseCookies = this.refuseCookies
    else if (this.hides(origin).length) stored.sites[origin] = this.hides(origin).map(({ selector, label }) => ({ selector, label }))
    else delete stored.sites[origin]
    mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 })
    const next = `${this.file}.${process.pid}`
    writeFileSync(next, `${JSON.stringify(stored, null, 2)}\n`, { mode: 0o600 })
    renameSync(next, this.file)
  }
}
