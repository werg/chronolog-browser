// SPDX-License-Identifier: MIT
// What the person sharing wants to find again next time: what was taken off a site, how they
// answer cookie boxes, and whether the others load public files by themselves.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import type { Hide } from '../types.js'

/** Per site: what every page of it can bear. */
const MAX_HIDES = 20
interface Stored {
  refuseCookies: boolean
  loadDirectly: boolean
  compressImages?: boolean
  sites: Record<string, Array<{ selector: string; label: string; mode?: 'hide' | 'blur' }>>
}

/** A selector and nothing else: it ends up in a style sheet. */
export const isSelector = (s: unknown): s is string => typeof s === 'string' && s.trim().length > 0 && s.length <= 400 && !/[{}<]/.test(s)

export class Kept {
  private readonly sites = new Map<string, Hide[]>()
  refuseCookies = false
  loadDirectly = true
  compressImages = false

  /** Without a file it lasts as long as this runs. */
  constructor(private readonly file: string | null) {
    const { refuseCookies, loadDirectly, compressImages, sites } = this.read()
    this.refuseCookies = refuseCookies
    this.loadDirectly = loadDirectly
    this.compressImages = Boolean(compressImages)
    for (const [origin, hides] of Object.entries(sites)) this.sites.set(origin, hides.map(h => ({ ...h, by: '' })))
  }

  hides(origin: string): Hide[] { return this.sites.get(origin) ?? [] }

  /** False where there is no more room. */
  take(origin: string, hide: Hide): boolean {
    const others = this.hides(origin).filter(h => h.selector !== hide.selector)
    if (others.length >= MAX_HIDES) return false
    this.sites.set(origin, [...others, hide])
    this.writeSite(origin)
    return true
  }

  putBack(origin: string, selector: string): void {
    const now = this.hides(origin)
    const left = now.filter(h => h.selector !== selector)
    if (left.length === now.length) return
    this.sites.set(origin, left)
    this.writeSite(origin)
  }

  setRefuse(on: boolean): void {
    this.refuseCookies = on
    this.write(stored => { stored.refuseCookies = on })
  }

  setDirect(on: boolean): void {
    this.loadDirectly = on
    this.write(stored => { stored.loadDirectly = on })
  }

  setCompress(on: boolean): void {
    this.compressImages = on
    this.write(stored => { stored.compressImages = on })
  }

  private read(): Stored {
    const found: Stored = { refuseCookies: false, loadDirectly: true, sites: {} }
    if (!this.file) return found
    let raw: Partial<Stored> | null
    try { raw = JSON.parse(readFileSync(this.file, 'utf8')) as Partial<Stored> | null } catch { return found }
    found.refuseCookies = raw?.refuseCookies === true
    found.loadDirectly = raw?.loadDirectly !== false
    if (raw?.compressImages === true) found.compressImages = true
    for (const [origin, hides] of Object.entries(raw?.sites ?? {})) {
      if (!Array.isArray(hides)) continue
      found.sites[origin] = hides.filter(h => isSelector(h?.selector)).slice(0, MAX_HIDES).map(h => ({
        selector: h.selector, label: String(h.label ?? '').slice(0, 80), ...(h.mode === 'blur' ? { mode: 'blur' as const } : {}),
      }))
    }
    return found
  }

  private writeSite(origin: string): void {
    this.write(({ sites }) => {
      if (this.hides(origin).length) sites[origin] = this.hides(origin).map(({ selector, label, mode }) => ({ selector, label, ...(mode === 'blur' ? { mode } : {}) }))
      else delete sites[origin]
    })
  }

  /** Another share may run on this computer: only what changed here is changed there. */
  private write(change: (stored: Stored) => void): void {
    if (!this.file) return
    const stored = this.read()
    change(stored)
    mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 })
    const next = `${this.file}.${process.pid}`
    writeFileSync(next, `${JSON.stringify(stored, null, 2)}\n`, { mode: 0o600 })
    renameSync(next, this.file)
  }
}
