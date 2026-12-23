// SPDX-License-Identifier: MIT
import type { Sum } from '../types.js'

/** Most of what the hoster's copy says is here too, and nothing lies over it that is not over the hoster's. */
export function alike(host: Sum, other: Sum): boolean {
  const lines = new Set(other.lines)
  const shared = host.lines.filter(l => lines.has(l)).length
  return shared >= host.lines.length * 0.6 && other.over.every(o => host.over.includes(o))
}

/** Whether a page has come to rest: what it says now is nearly what it said before. */
export function settled(before: Sum, now: Sum): boolean {
  const known = new Set(before.lines)
  return now.lines.length > 0 && now.lines.filter(l => known.has(l)).length >= 0.9 * Math.max(before.lines.length, now.lines.length) && now.over.length === before.over.length
}
