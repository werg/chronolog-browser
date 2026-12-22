// SPDX-License-Identifier: MIT
/** Where an action happened: an element, described so that every copy of the page finds the same one. */
export interface Anchor {
  id?: string
  testId?: string
  name?: string
  label?: string
  tag: string
  text?: string
  /** Position below the nearest ancestor with an id, or below the body. */
  path: string
  /** Shadow host holding the element. */
  host?: Anchor
}

export type OpKind = 'click' | 'text' | 'check' | 'select' | 'key' | 'drag' | 'back'

/** One finished action, as it stands in the log. */
export interface PageOp {
  opId: string
  pageId: string
  kind: OpKind
  /** Which embedded document, as positions of iframes from the top; empty for the page itself. */
  frame?: number[]
  at?: Anchor | null
  /** `text`: what replaced `cut` characters from `pos`. `select`: the value. */
  text?: string
  pos?: number
  cut?: number
  /** `text`: what the field held before, unless long, and how much of the log its author had then. */
  base?: string
  seen?: number
  on?: boolean
  key?: string
  /** Modifier keys: Ctrl 1, Meta 2, Shift 4, Alt 8. */
  mods?: number
  /** `click`: where inside the element, 0..1, or in pixels with `px`. */
  x?: number
  y?: number
  /** `drag`: x and y in turn, from press to release, measured like a click. */
  path?: number[]
  px?: boolean
  seq?: number
  author?: string
  atMs?: number
}

export type SeatRole = 'controller' | 'viewer'

export interface Seat { role: SeatRole; label: string; atMs: number }

export interface PageRecord {
  id: string
  url: string
  title: string
  author: string
  atMs: number
  host: string
  /** Parts of its contents in the log, if any. */
  kept?: number
}

export interface BrowserSummary {
  host: string | null
  /** The hoster's tab: a device may have the room open in several. */
  hostSession: string | null
  /** When this sharing began. */
  since: number
  newcomers: SeatRole
  page: PageRecord | null
  seats: Record<string, Seat>
  opSeq: number
  /** Not recorded: known only to the tabs taking part. */
  live?: boolean
}

export interface BrowserCookie {
  name: string
  value: string
  domain: string
  path: string
  expires?: number
  httpOnly?: boolean
  secure?: boolean
  sameSite?: 'Strict' | 'Lax' | 'None'
}

export interface Approval {
  id: string
  origin: string
  method: string
  url: string
  /** Device that acted. */
  author: string
}

export type ApprovalDecision = 'once' | 'origin' | 'deny'

/** A script, stylesheet or module a document needs before it can run. */
export interface Need { url: string; hash: string | null }

export interface PageStorage {
  local: Record<string, string>
  session: Record<string, string>
}

export interface DocumentHead {
  url: string
  status: number
  needs: Need[]
  /** Cookies scripts may read. */
  cookies: string[]
  /** `localStorage` and `sessionStorage` as they stood when this document opened. */
  storage?: PageStorage
}

export interface PageHead extends DocumentHead {
  id: string
  /** Device that opened it; '' for the companion's first page. */
  by: string
  seed: number
  /** Wall clock when the hoster opened it: every copy starts its clock here. */
  now: number
}
