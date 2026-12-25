// SPDX-License-Identifier: MIT
import type { BoardCard } from './shared/board.js'
import type { SharedLens } from './shared/lenses.js'
import type { CanvasFrame } from './shared/morph.js'

export type { BoardCard, SharedLens, CanvasFrame }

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
  /** Enclosing link path or semantic cue for dynamic feeds and photo grids. */
  href?: string
  /** Shadow host holding the element. */
  host?: Anchor
}

export type OpKind = 'click' | 'text' | 'check' | 'select' | 'key' | 'drag' | 'wheel' | 'back' | 'media' | 'dnd'

export type Px = 'corner' | 'middle'

export interface MediaOp {
  action: 'play' | 'pause' | 'seek'
  time: number
  rate?: number
}

/** One finished action, as it stands in the log. */
export interface PageOp {
  opId: string
  pageId: string
  kind: OpKind
  /** Which embedded document, as positions of iframes from the top; empty for the page itself. */
  frame?: number[]
  at?: Anchor | null
  /** Drop target for `dnd`. */
  to?: Anchor | null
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
  /** Mouse button for `click` (2 = right-click / context menu). */
  button?: number
  /** Click count for `click` (2 = double-click). */
  clicks?: number
  /** Media playback state change for `media`. */
  media?: MediaOp
  /** `click`: where inside the element, 0..1, or in pixels as `px` says. */
  x?: number
  y?: number
  /** `drag`: x and y in turn, from press to release, measured like a click. `wheel`: how far across, how far down, and ms since the turn before. */
  path?: number[]
  /** Pixels from the upper left corner, or from the middle: that is what a map keeps in place in windows of other sizes. */
  px?: Px
  seq?: number
  author?: string
  atMs?: number
}

export interface SharedTab {
  id: string
  url: string
  title: string
  active: boolean
}

export interface NavState {
  tabs: SharedTab[]
  canBack: boolean
  canForward: boolean
}

/** Where someone points: a place in an element, 0..1 each way. On a canvas also its size, as maps keep their middle. */
export interface Pointer { at: Anchor; x: number; y: number; w?: number; h?: number }

/** What someone has in view: a point of an element, and how far down the window it is. */
export interface View {
  /** What scrolls, if not the page. */
  scroller: Anchor | null
  ref: Anchor | null
  /** Where in `ref`, and where in the window, 0..1. */
  in: number
  down: number
  /** How far it is scrolled of all it can, 0..1: where `ref` is not to be found. */
  top: number
  left: number
}

/** Something taken off or blurred on the page for everyone. */
export interface Hide { selector: string; /** What it said, for people. */ label: string; /** Device that did it. */ by: string; /** 'hide' removes it from view; 'blur' keeps layout while redacting content. */ mode?: 'hide' | 'blur' }

/** A bookmarked page/listing shared in the room's shortlist. */
export interface PinnedItem {
  id: string
  url: string
  title: string
  note?: string
  by: string
  atMs: number
  votes: string[]
}

/** A marked moment in a recorded session, for jumping straight to decisions on replay. */
export interface MomentMark {
  id: string
  pageId: string
  opSeq: number
  label: string
  by: string
  atMs: number
}

/** Something that lies over the page. `text` is empty where it says nothing. */
export interface Cover { text: string; cookies: boolean }

/** What a copy shows, to tell whether two show the same: its lines of text, shortened, and what lies over them. */
export interface Sum { lines: string[]; over: string[] }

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
  /** Shared shortlist of pinned listings, flights, posts or albums. */
  pins?: PinnedItem[]
  /** Bookmarked moments in recorded sessions. */
  marks?: MomentMark[]
  /** Active shared multiplayer Web Lenses applied across every participant's view. */
  lenses?: SharedLens[]
  /** Multi-tab Synthesis Canvas cards clipped across sites for live comparison. */
  board?: BoardCard[]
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
