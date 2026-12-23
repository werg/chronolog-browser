// SPDX-License-Identifier: MIT
// What rewriting did to a file, so that whoever can load the original needs only this.

/** In turns: copy so many characters, leave out so many, and put this in. */
export type Changes = Array<number | string>

/**
 * How far apart the two may run, and how many characters tell that they run alike again. Names and wrappers
 * first, then what was left out as a whole, such as comments. The further away, the more it takes: scripts
 * repeat themselves, and what was skipped by mistake is lost for the rest of the file.
 */
const REACH = [[120, 10], [500, 18], [2_000, 32], [8_000, 48], [80_000, 80]]

/** Null where they have too little in common. Whether the changes are worth it shows once they are packed. */
export function changesOf(before: string, after: string): Changes | null {
  const out: Changes = []
  let i = 0
  let j = 0
  while (j < after.length) {
    const from = i
    while (i < before.length && j < after.length && before.charCodeAt(i) === after.charCodeAt(j)) { i++; j++ }
    const same = i - from
    if (j >= after.length) {
      out.push(same, 0, '')
      break
    }
    let skip = before.length - i
    let put = after.length - j
    let found = false
    for (const [reach, anchor] of REACH) {
      const near = before.slice(i, i + reach)
      let best = Infinity
      // The nearest place, not the first one found.
      for (let k = 0; k < Math.min(reach / 2, 4_000, best) && j + k + anchor <= after.length; k++) {
        const at = near.indexOf(after.substr(j + k, anchor))
        if (at === -1 || at + k >= best) continue
        best = at + k
        skip = at
        put = k
      }
      if ((found = best < Infinity)) break
    }
    if (!found && put > 2_000 && put > after.length / 2) return null
    out.push(same, skip, after.substr(j, put))
    i += skip
    j += put
  }
  return out
}

export function applyChanges(before: string, changes: Changes): string {
  const out: string[] = []
  let at = 0
  for (let i = 0; i < changes.length; i += 3) {
    const copy = Number(changes[i])
    out.push(before.slice(at, at + copy), String(changes[i + 2]))
    at += copy + Number(changes[i + 1])
  }
  return out.join('')
}
