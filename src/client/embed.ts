// SPDX-License-Identifier: MIT
// `@chronolog/browser/viewer`: a shared browser as a view inside another app's room (a call, a
// Desktop window), over that room's own session and direct links.
//
//   const view = mountSharedBrowser(element, { session, links: attachment.rtc })
//   view.destroy()
import { EXAMPLE, shareCommand, shareUri, toAddress, type SignIn } from './address.js'
import { h, icon, type IconName } from './dom.js'
import type { PeerLinks } from './peers.js'
import { Room, newId, sessionPrincipalId, type PersonalSite, type RoomSession } from './room.js'
import { replayView } from './replay-view.js'
import { exportBoardCsv, exportBoardJson, filterBoardCards, scoreOfCard, sortBoardCards, type BoardSortBy } from '../shared/board.js'
import { BUILT_IN_SHARED_LENSES, decodeSharedLens, encodeSharedLens, inspectSharedLensCapabilities, verifySharedLensSignature } from '../shared/lenses.js'
import type { Anchor, Approval, ApprovalDecision, CanvasFrame, Hide, SeatRole, SharedLens } from '../types.js'
import CSS from './embed.css'

export interface PageSession extends RoomSession {
  readonly genesis?: { readonly privateLog?: boolean }
  /** Page sessions: who reads a topic. `public` is set when that includes people outside the room. */
  readonly groups?: { visibility?(target: string): Promise<{ readonly public?: boolean }> | { readonly public?: boolean } }
}

export interface SharedBrowserOptions {
  session: PageSession
  /** The room's direct links: `attachment.rtc` of a page. Without them only the hoster sees the page. */
  links: PeerLinks | null
  /** Topic the application binds the reducer to (`@chronolog/browser/domain`). */
  topic?: string
  /** This person's name. */
  label?: string
  /** Name of a member, by device key. */
  nameOf?(device: string): string | null | undefined
  /** False hides everything that would act in the room. */
  canWrite?(): boolean
  /** Whether non-members can read this room, if the session cannot say. If so, or if unknown, sharing and joining ask first. */
  isPublic?(): boolean | undefined
  /** How people get the companion program. `https://example.com` in it stands for the site they name. */
  command?: string
  /** Where words typed into the address bar are looked up; `%s` stands for them. */
  search?: string
}

export interface SharedBrowserHandle {
  update(): void
  fit(): void
  focus(): void
  destroy(): void
  /** Bytes over this tab's direct link to the hoster so far. */
  traffic(): { sent: number; received: number }
}

/** Undefined when the session does not say: never taken for "private". */
function publicByLog({ content, genesis }: PageSession): boolean | undefined {
  const visibility = content?.visibilityFor?.()
  if (visibility) return visibility === 'public'
  return genesis?.privateLog === undefined ? undefined : !genesis.privateLog
}

export function mountSharedBrowser(container: HTMLElement | ShadowRoot, {
  session, links, topic = 'browser', label = '', nameOf = () => null, canWrite = () => true, isPublic = () => undefined,
  command = `tendril share ${EXAMPLE}`, search = 'https://duckduckgo.com/?q=%s',
}: SharedBrowserOptions): SharedBrowserHandle {
  let destroyed = false
  let ready = false
  /** This person asked to share in place of a hoster who is away, or accepted a handoff. */
  let offering = false
  let handoffUrl = ''
  let handoffKeepRoom = false
  let joining = false
  let shownUrl = ''
  let drawing = false
  let matchHostView = false
  let pendingSelection: { quote: string; at?: Anchor } | null = null
  let reach = publicByLog(session)
  const me = sessionPrincipalId(session)
  const roomIsPublic = (): boolean | undefined => reach ?? isPublic()
  // A name someone gave themselves comes with their key, so that nobody passes for another person.
  const name = (device: string): string => {
    const known = nameOf(device)
    if (known) return known
    const own = room.summary?.seats[device]?.label
    const key = device.slice(0, 8)
    return !own || own === key ? key : `${own} (${key})`
  }
  /** Short, for pointers and the like. With the key only where two go by the same name. */
  const nick = (device: string): string => {
    const own = nameOf(device) || room.summary?.seats[device]?.label
    if (!own) return device.slice(0, 8)
    const twins = Object.entries(room.summary?.seats ?? {}).some(([d, seat]) => d !== device && (nameOf(d) || seat.label) === own)
    return twins ? name(device) : own
  }
  const COLORS = ['#c2410c', '#0f766e', '#7c3aed', '#be185d', '#1d4ed8', '#4d7c0f', '#a16207', '#0e7490']
  /** By who came when: the same for everyone, and no two alike before the colors run out. */
  const colorOf = (device: string): string => COLORS[Math.max(0, Object.keys(room.summary?.seats ?? {}).indexOf(device)) % COLORS.length]
  const avatar = (device: string): HTMLElement => {
    const el = h('span', { class: `avatar${room.isHere(device) ? '' : ' away'}`, 'aria-hidden': 'true' }, ([...nick(device).trim()][0] ?? '?').toUpperCase())
    el.style.background = colorOf(device)
    return el
  }

  // ---- Layout ----
  const button = (text: string, title: string, run: () => void, sign?: IconName): HTMLButtonElement =>
    h('button', { type: 'button', title, 'aria-label': title, onclick: run }, sign ? icon(sign) : null, text ? h('span', {}, text) : null) as HTMLButtonElement
  const backButton = button('', 'Back', () => room.travel(-1), 'back')
  const forwardButton = button('', 'Forward', () => room.travel(1), 'forward')
  const reloadButton = button('', 'Reload', () => room.reload(), 'reload')
  const newTabButton = button('', 'Open a new shared tab', () => room.openTab(), 'plus')
  const address = h('input', { class: 'address', type: 'text', spellcheck: false, autocomplete: 'off', 'aria-label': 'Address', placeholder: 'Search or enter an address', enterkeyhint: 'go' }) as HTMLInputElement
  const form = h('form', { class: 'bar' }, backButton, forwardButton, reloadButton, address, newTabButton) as HTMLFormElement
  const tabBar = h('div', { class: 'tabs hidden', role: 'tablist', 'aria-label': 'Shared tabs' })
  const status = h('span', { class: 'status', role: 'status' })
  const soloButton = button('Just me', 'Use the page by yourself for a while. The others see nothing of it, and nothing is submitted.', () => room.setSolo(!room.solo), 'solo')
  const muteButton = button('', 'Mute videos on this page only for you', () => room.setMuted(!room.muted), 'sound')
  const spotlightButton = button('Point', 'Highlight where you click without clicking the page (or hold Alt and click)', () => {
    room.setSpotlight(!room.spotlight)
    if (room.spotlight) {
      drawing = false
      ink.classList.remove('active')
      notice('Spotlight on: click anywhere to point it out without clicking the page.')
    }
    paint()
  }, 'spotlight')
  const drawButton = button('Draw', 'Draw temporary circles or arrows on screen for everyone (fades after 8s)', () => {
    drawing = !drawing
    if (drawing && room.spotlight) room.setSpotlight(false)
    ink.classList.toggle('active', drawing)
    if (drawing) notice('Draw mode on: sketch anywhere on screen. Strokes fade out automatically.')
    paint()
  }, 'draw')
  const matchViewButton = button('Match screen', 'Match the sharer’s screen width so menus and layouts line up 1-for-1', () => {
    matchHostView = !matchHostView
    applyViewportMatch()
    paint()
  }, 'fit')
  const bookmarkButton = button('Mark', 'Bookmark this moment in the recording so teammates can jump right here', () => {
    const labelText = window.prompt('Label for this moment (e.g. “Favorite rental” or “Approved post”):', '')
    if (labelText === null) return
    void room.bookmarkMoment(labelText.trim() || 'Bookmarked moment').then(ok => { if (ok) notice('Moment bookmarked in the recording.') })
  }, 'bookmark')
  const pins = h('div', { class: 'pins hidden', role: 'region', 'aria-label': 'Pinned shortlist' })
  const pinsButton = button('Pins', 'Shared shortlist of pinned pages, listings, flights or posts', () => {
    const opening = pins.classList.contains('hidden')
    closePopovers('pins')
    pins.classList.toggle('hidden', !opening)
    pinsButton.setAttribute('aria-expanded', String(opening))
    if (opening) paintPins()
  }, 'pin')
  pinsButton.setAttribute('aria-expanded', 'false')
  pins.addEventListener('keydown', ev => {
    if (ev.key !== 'Escape') return
    closePopovers()
    pinsButton.focus()
  })
  const lensesPanel = h('div', { class: 'lenses hidden', role: 'region', 'aria-label': 'Shared Web Lenses' })
  const lensesButton = button('Lenses', 'Apply live shared adaptations (Trip Compare, Senior Mode, Privacy Focus, or paste a vitamin-lens:// link) for everyone', () => {
    const opening = lensesPanel.classList.contains('hidden')
    closePopovers('lenses')
    lensesPanel.classList.toggle('hidden', !opening)
    lensesButton.setAttribute('aria-expanded', String(opening))
    if (opening) paintLenses()
  }, 'lens')
  lensesButton.setAttribute('aria-expanded', 'false')
  lensesPanel.addEventListener('keydown', ev => {
    if (ev.key !== 'Escape') return
    closePopovers()
    lensesButton.focus()
  })
  const boardPanel = h('div', { class: 'board hidden', role: 'region', 'aria-label': 'Multi-tab Synthesis Board' })
  let boardSort: BoardSortBy = 'votes'
  let boardQuery = ''
  let boardExpanded = false
  const boardButton = button('Board', 'Multi-tab comparison board: clip cards from different sites, sort by price/rating/votes, and jump back', () => {
    const opening = boardPanel.classList.contains('hidden')
    closePopovers('board')
    boardPanel.classList.toggle('hidden', !opening)
    boardButton.setAttribute('aria-expanded', String(opening))
    if (opening) paintBoard()
  }, 'board')
  boardButton.setAttribute('aria-expanded', 'false')
  boardPanel.addEventListener('keydown', ev => {
    if (ev.key !== 'Escape') return
    closePopovers()
    boardButton.focus()
  })
  const catchUpButton = button('Catch up', 'Someone did something your page does not have. Open it again as it is for the others.', () => room.catchUpNow(), 'reload')
  let personal: PersonalSite[] = []
  let trustedOrigins: string[] = []
  const leftovers = h('div', { class: 'leftovers hidden', role: 'region', 'aria-label': 'Leftover overlays' })
  let look: { leftovers: Array<{ selector: string; text: string }>; scrollLocked: boolean; contentHidden: boolean } | null = null
  const closePopovers = (except?: 'people' | 'clean' | 'pins' | 'lenses' | 'board'): void => {
    if (except !== 'people' && !people.classList.contains('hidden')) {
      people.classList.add('hidden')
      peopleButton.setAttribute('aria-expanded', 'false')
    }
    if (except !== 'clean' && !leftovers.classList.contains('hidden')) {
      leftovers.classList.add('hidden')
      cleanButton.setAttribute('aria-expanded', 'false')
    }
    if (except !== 'pins' && !pins.classList.contains('hidden')) {
      pins.classList.add('hidden')
      pinsButton.setAttribute('aria-expanded', 'false')
    }
    if (except !== 'lenses' && !lensesPanel.classList.contains('hidden')) {
      lensesPanel.classList.add('hidden')
      lensesButton.setAttribute('aria-expanded', 'false')
    }
    if (except !== 'board' && !boardPanel.classList.contains('hidden')) {
      boardPanel.classList.add('hidden')
      boardButton.setAttribute('aria-expanded', 'false')
    }
  }
  const cleanButton = button('Clean up', 'Take something off the page for everyone, or put it back', () => {
    const opening = leftovers.classList.contains('hidden')
    closePopovers('clean')
    leftovers.classList.toggle('hidden', !opening)
    cleanButton.setAttribute('aria-expanded', String(opening))
  })
  cleanButton.setAttribute('aria-expanded', 'false')
  leftovers.addEventListener('keydown', ev => {
    if (ev.key !== 'Escape') return
    closePopovers()
    cleanButton.focus()
  })
  const people = h('div', { class: 'people hidden' })
  const faces = h('span', { class: 'faces' })
  people.addEventListener('keydown', ev => {
    if (ev.key !== 'Escape') return
    closePopovers()
    peopleButton.focus()
  })
  const peopleButton = button('', 'See who is here and who may control the page', () => {
    const opening = people.classList.contains('hidden')
    closePopovers('people')
    people.classList.toggle('hidden', !opening)
    peopleButton.setAttribute('aria-expanded', String(opening))
    if (opening) paintPeople()
  })
  peopleButton.classList.add('who')
  peopleButton.setAttribute('aria-expanded', 'false')
  peopleButton.append(faces)
  const followButton = button('', 'Scroll along with someone', () => room.follow(room.following ? null : leader()), 'follow')
  followButton.append(h('span', {}))
  // Its text says whom, and whether it is on.
  followButton.removeAttribute('aria-label')
  const gatherButton = button('Bring everyone here', 'Take everyone to what you have in view', () => {
    notice(room.gather() ? 'The others had something else in view. The page opens for everyone where you are.' : 'Everyone is brought to what you see.')
  }, 'gather')
  const handButton = button('Ask for control', 'Ask the person sharing to let you click and type', () => {
    room.askForControl()
    handButton.disabled = true
    setTimeout(() => { handButton.disabled = false }, 15_000)
    notice('Asked. You can click and type once they agree.')
  }, 'hand')
  const prepareButton = button('Pause', 'Have the browser to yourself for a moment: answer a cookie box, sign in, find a page. The others wait until you show it.', () => room.prepare(), 'solo')
  /** After showing a page the hoster hears once that it arrived. */
  let tellSamePage: string | null = null
  const showButton = button('Show everyone', 'Share this page as it is now, with what you did on it. Pages you had open before it stay yours.', () => {
    void askThenShow()
  }, 'share')
  showButton.classList.add('primary')
  const refuseButton = button('Refuse cookies', 'Answer cookie boxes by itself, always with only what is necessary. A box without that choice stays for you.', () => room.setRefuse(!room.refuses))
  async function askThenShow(): Promise<void> {
    showButton.disabled = true
    const found = await room.covers()
    showButton.disabled = false
    if (destroyed || !room.preparing) return
    requests.querySelector('[data-id="covered"]')?.remove()
    if (!found.length) return showNow()
    const what = found.map(c => (c.text ? `“${c.text.length > 60 ? `${c.text.slice(0, 60)}…` : c.text}”` : 'Something without words')).join(', ')
    const el = h('div', { class: 'request', role: 'alertdialog', 'aria-label': 'Something still covers the page', 'data-id': 'covered' },
      h('strong', {}, found.every(c => c.cookies) ? 'A cookie box is still open' : 'Something still covers the page'),
      h('p', {}, `${what}. Everyone would see it. Close it on the page, or take it off with “Clean up”.`),
      h('div', { class: 'choices' }, button('Not yet', 'Go back to the page', () => el.remove()), button('Show anyway', 'Show the page to everyone as it is', () => { el.remove(); showNow() })))
    requests.append(el)
    el.querySelector('button')!.focus()
  }
  function showNow(): void {
    showButton.disabled = true
    tellSamePage = room.page?.head.id ?? ''
    void room.showEveryone()
    setTimeout(() => { showButton.disabled = false }, 3000)
  }
  const takeOverButton = button('Share mine instead', 'Share a browser from this computer instead', () => { offering = true; paint() }, 'share')
  const recordingsButton = button('Recordings', 'Recordings of pages that were shared here', () => void showRecordings(), 'recordings')
  const stopButton = button('Stop sharing', 'Stop sharing', () => void room.stopSharing().then(paint), 'stop')
  stopButton.classList.add('stop')
  const pickBannerText = h('span', {}, 'Click anything on the page to hide it for everyone.')
  const pickBanner = h('div', { class: 'pick-banner hidden', role: 'status' },
    pickBannerText,
    button('Cancel', 'Stop pointing at things to hide', () => {
      room.pick(false)
      root.classList.remove('picking')
      aim.classList.add('hidden')
      pickBanner.classList.add('hidden')
    }))
  const hlBar = h('div', { class: 'hl-bar hidden', role: 'status' },
    button('Highlight for everyone', 'Share your selected text highlight with everyone on screen', () => {
      if (!pendingSelection) return
      room.shareHighlight(pendingSelection.quote, pendingSelection.at, colorOf(me))
      notice(`Highlighted “${pendingSelection.quote.slice(0, 60)}${pendingSelection.quote.length > 60 ? '…' : ''}” for everyone.`)
      pendingSelection = null
      hlBar.classList.add('hidden')
    }))
  const SVG_NS = 'http://www.w3.org/2000/svg'
  const ink = document.createElementNS(SVG_NS, 'svg')
  ink.setAttribute('class', 'ink')
  ink.setAttribute('viewBox', '0 0 1000 1000')
  ink.setAttribute('preserveAspectRatio', 'none')
  const requests = h('div', { class: 'requests' })
  const notices = h('div', { class: 'notices', 'aria-live': 'polite' })
  const card = h('div', { class: 'start' })
  /** Around what would go. */
  const aim = h('i', { class: 'aim hidden' })
  const pointers = h('div', { class: 'pointers', 'aria-hidden': 'true' }, aim)
  const stage = h('div', { class: 'stage' }, pointers, ink, pickBanner, hlBar, leftovers, people, pins, lensesPanel, boardPanel, requests, notices, card)
  const root = h('div', { class: 'cb-shared' }, h('style', {}, CSS), tabBar,
    h('div', { class: 'top' }, form, boardButton, pinsButton, lensesButton, peopleButton, muteButton, soloButton, recordingsButton, stopButton),
    h('div', { class: 'strip' }, status, spotlightButton, drawButton, matchViewButton, bookmarkButton, cleanButton, catchUpButton, takeOverButton, handButton, followButton, gatherButton, prepareButton, refuseButton, showButton), stage)
  container.append(root)

  // ---- Ephemeral freehand drawing overlay ----
  interface StrokeState { path: SVGPathElement; pts: number[]; timer?: ReturnType<typeof setTimeout> }
  const strokes = new Map<string, StrokeState>()
  const renderStroke = (who: string, id: string, pts: number[], done?: boolean): void => {
    let s = strokes.get(id)
    if (!s) {
      const path = document.createElementNS(SVG_NS, 'path')
      path.setAttribute('stroke', colorOf(who))
      path.setAttribute('fill', 'none')
      path.setAttribute('stroke-width', '4')
      path.setAttribute('stroke-linecap', 'round')
      path.setAttribute('stroke-linejoin', 'round')
      path.setAttribute('vector-effect', 'non-scaling-stroke')
      ink.append(path)
      strokes.set(id, s = { path, pts: [] })
    }
    s.pts.push(...pts)
    let d = ''
    for (let i = 0; i + 1 < s.pts.length; i += 2) d += `${i === 0 ? 'M' : 'L'}${(s.pts[i]! * 1000).toFixed(1)} ${(s.pts[i + 1]! * 1000).toFixed(1)} `
    s.path.setAttribute('d', d)
    if (s.timer) clearTimeout(s.timer)
    s.timer = setTimeout(() => {
      s!.path.classList.add('fading')
      setTimeout(() => { s!.path.remove(); strokes.delete(id) }, 600)
    }, done ? 7500 : 12_000)
  }
  let localStroke: { id: string; pts: number[]; sent: number; timer: ReturnType<typeof setTimeout> | null } | null = null
  const inkPt = (ev: PointerEvent): [number, number] => {
    const r = ink.getBoundingClientRect()
    return [Math.max(0, Math.min(1, (ev.clientX - r.left) / Math.max(1, r.width))), Math.max(0, Math.min(1, (ev.clientY - r.top) / Math.max(1, r.height)))]
  }
  const flushStroke = (done = false): void => {
    const s = localStroke
    if (!s) return
    if (s.timer) { clearTimeout(s.timer); s.timer = null }
    const fresh = s.pts.slice(s.sent)
    s.sent = s.pts.length
    if (fresh.length || done) room.sendStroke({ id: s.id, pts: fresh, ...(done ? { done: true } : {}) })
  }
  ink.addEventListener('pointerdown', ev => {
    if (!drawing || ev.button !== 0) return
    ev.preventDefault()
    ink.setPointerCapture(ev.pointerId)
    const [x, y] = inkPt(ev)
    localStroke = { id: newId(), pts: [x, y], sent: 0, timer: null }
    renderStroke(me, localStroke.id, [x, y], false)
  })
  ink.addEventListener('pointermove', ev => {
    if (!localStroke || !(ev.buttons & 1)) return
    const [x, y] = inkPt(ev)
    const lastX = localStroke.pts[localStroke.pts.length - 2]!
    const lastY = localStroke.pts[localStroke.pts.length - 1]!
    if (Math.hypot(x - lastX, y - lastY) < 0.004) return
    localStroke.pts.push(x, y)
    renderStroke(me, localStroke.id, [x, y], false)
    localStroke.timer ??= setTimeout(() => flushStroke(false), 45)
  })
  const endLocalStroke = (): void => {
    if (!localStroke) return
    const id = localStroke.id
    flushStroke(true)
    renderStroke(me, id, [], true)
    localStroke = null
  }
  ink.addEventListener('pointerup', endLocalStroke)
  ink.addEventListener('pointercancel', endLocalStroke)

  // ---- Breakpoint / Viewport width matching ----
  const applyViewportMatch = (): void => {
    const frame = room.shown?.sandbox.element
    if (!frame) return
    const vp = room.hostViewport
    const active = matchHostView && !room.isHost && !room.solo && Boolean(vp && vp.w >= 200)
    stage.classList.toggle('matched-view', active)
    if (!active || !vp) {
      frame.style.width = ''
      frame.style.height = ''
      frame.style.transform = ''
      frame.style.left = ''
      return
    }
    const sw = Math.max(1, stage.clientWidth)
    const sh = Math.max(1, stage.clientHeight)
    const scale = Math.min(1, sw / vp.w)
    frame.style.width = `${vp.w}px`
    frame.style.height = `${Math.round(sh / scale)}px`
    frame.style.transform = scale < 1 ? `scale(${scale})` : ''
    frame.style.left = scale >= 1 ? `${Math.max(0, Math.round((sw - vp.w) / 2))}px` : '0px'
  }
  const resizeObserver = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(() => {
    room.reportViewport(stage.clientWidth, stage.clientHeight)
    applyViewportMatch()
  }) : null
  resizeObserver?.observe(stage)

  root.addEventListener('pointerdown', ev => {
    const path = ev.composedPath()
    if (!path.includes(people) && !path.includes(peopleButton) && !path.includes(leftovers) && !path.includes(cleanButton) && !path.includes(pins) && !path.includes(pinsButton) && !path.includes(lensesPanel) && !path.includes(lensesButton) && !path.includes(boardPanel) && !path.includes(boardButton)) closePopovers()
  })

  form.addEventListener('submit', ev => {
    ev.preventDefault()
    if (!address.value.trim()) return
    room.open(toAddress(address.value, search))
    address.blur()
  })

  function notice(message: string, action?: { label: string; run: () => void }): void {
    if ([...notices.children].some(n => n.firstChild?.textContent === message)) return
    const el = h('div', { class: 'notice' }, h('span', {}, message),
      action ? button(action.label, action.label, () => { el.remove(); action.run() }) : null)
    notices.append(el)
    while (notices.children.length > 4) notices.firstChild!.remove()
    setTimeout(() => el.remove(), action ? 11_000 : 7_000)
  }

  // The whole address at once, as browsers do: it is mostly replaced, seldom edited.
  address.addEventListener('focus', () => address.select())
  address.addEventListener('keydown', ev => {
    if (ev.key !== 'Escape') return
    address.value = shownUrl
    address.blur()
  })

  let shownBefore = ''
  const setAddress = (url: string): void => {
    shownUrl = url
    if (address.ownerDocument.activeElement !== address && (address.getRootNode() as ShadowRoot).activeElement !== address) address.value = url
  }

  // ---- The others' pointers ----
  interface Mark { el: HTMLElement; label: HTMLElement; idle: ReturnType<typeof setTimeout> | undefined; at: string; off?: string }
  const marks = new Map<string, Mark>()
  /** A pointer that rests is in the way of what is under it. */
  const REST_MS = 8000
  const EDGE_ARROW: Record<string, string> = { top: '↑ ', bottom: '↓ ', left: '← ', right: '→ ' }
  function drawPointers(spots: Array<{ who: string; x: number; y: number; off?: 'top' | 'bottom' | 'left' | 'right' }>): void {
    for (const [who, mark] of marks) {
      if (spots.some(s => s.who === who)) continue
      clearTimeout(mark.idle)
      mark.el.remove()
      marks.delete(who)
    }
    for (const { who, x, y, off } of spots) {
      let mark = marks.get(who)
      if (!mark) {
        const tag = h('span', {}, nick(who))
        const el = h('div', {
          class: 'pointer', 'data-who': nick(who),
          onclick: () => {
            if (!mark?.off) return
            room.follow(who)
            notice(`Jumped to ${nick(who)}.`)
          },
        }, icon('pointer'), tag)
        el.style.setProperty('--who', colorOf(who))
        pointers.append(el)
        marks.set(who, mark = { el, label: tag, idle: undefined, at: '' })
      }
      const at = `translate(${Math.round(x)}px, ${Math.round(y)}px)`
      if (off !== mark.off) {
        mark.off = off
        mark.el.classList.toggle('edge', Boolean(off))
        mark.el.title = off ? `Click to jump to ${nick(who)}` : ''
        mark.label.textContent = off ? `${EDGE_ARROW[off]}${nick(who)}` : nick(who)
      }
      if (at === mark.at) continue
      mark.at = at
      wake(mark)
      mark.el.style.transform = at
    }
  }
  function wake(mark: Mark): void {
    clearTimeout(mark.idle)
    mark.el.classList.remove('resting')
    mark.idle = setTimeout(() => mark.el.classList.add('resting'), REST_MS)
  }
  function tap(device: string, ping = false): void {
    const mark = marks.get(device)
    if (!mark) return
    wake(mark)
    const ring = h('i', { class: ping ? 'tap ping' : 'tap' })
    mark.el.append(ring)
    setTimeout(() => ring.remove(), ping ? 2400 : 600)
  }

  /** Whom "Follow" means: the person sharing, or for them the one who is here with them. */
  const leader = (): string | null => {
    const s = room.summary
    if (!s?.host) return null
    if (!room.isHost) return s.host
    return Object.keys(s.seats).find(d => d !== me && room.isHere(d)) ?? null
  }
  let lastPage: { id: string; url: string } | null = null
  /** Who took everyone along, and where to. */
  function tellOpened({ id, url, by }: { id: string; url: string; by: string }): void {
    if (lastPage && lastPage.id !== id && by && by !== me && !room.solo) notice(lastPage.url === url ? `${nick(by)} reloaded the page.` : `${nick(by)} opened ${new URL(url).host}.`)
    lastPage = { id, url }
  }

  const room = new Room(session, topic, links, {
    onSummary: s => {
      void lookForRecordings()
      if (s.host && s.host !== me && room.link === 'open') offering = false
      if (s.host && !room.isMember && canWrite() && roomIsPublic() === false) void join()
      paint()
    },
    onLink: () => paint(),
    onPage: sandbox => {
      stage.prepend(sandbox.element)
      if (sandbox !== room.shown?.sandbox) return
      root.classList.remove('opening')
      requests.querySelector('.away')?.remove()
      setAddress(sandbox.page.url)
      look = null
      pendingSelection = null
      hlBar.classList.add('hidden')
      if (sandbox.page.id !== lastPage?.id) hides = []
      tellOpened(sandbox.page)
      applyViewportMatch()
      paint()
    },
    onMoved: at => setAddress(at.url),
    onOpenFailed: () => {
      setAddress(root.classList.contains('opening') ? shownBefore : shownUrl)
      root.classList.remove('opening')
    },
    onAway: url => {
      setAddress(root.classList.contains('opening') ? shownBefore : shownUrl)
      root.classList.remove('opening')
      addAway(url)
    },
    onOpening: url => {
      if (!root.classList.contains('opening')) shownBefore = shownUrl
      root.classList.add('opening')
      setAddress(url)
    },
    onAsk: addRequest,
    onAnswered: id => requests.querySelector(`[data-id="${CSS_escape(id)}"]`)?.remove(),
    onNotice: message => {
      if (message.startsWith('You are watching only.') && !room.isHost && canWrite()) {
        return notice(message, { label: 'Ask for control', run: () => handButton.click() })
      }
      if (message.startsWith('The others went to ') && room.solo) {
        return notice(message, { label: 'Rejoin others', run: () => room.setSolo(false) })
      }
      notice(message)
    },
    onHeld: host => {
      const site = personal.find(({ site: s }) => host === s || host.endsWith(`.${s}`))?.site
      notice(`Parts of the page stay empty for others, because you are signed in at ${host}.`, site ? {
        label: `Let others see ${site}`,
        run: () => { room.lend(site, true); notice(`Others’ pages can now load from ${site}.`) },
      } : undefined)
    },
    onPersonal: sites => { personal = sites; paint() },
    onTrusted: origins => { trustedOrigins = origins; paint() },
    onNav: () => paintTabs(),
    onHides: next => {
      // Once for each: what is off a site stays off on its other pages.
      const at = new URL(room.page!.head.url).origin
      const fresh = next.filter(({ selector }) => !toldOff.has(`${at} ${selector}`))
      for (const { selector, label, by } of fresh) {
        toldOff.add(`${at} ${selector}`)
        if (by && by !== me) notice(`${nick(by)} took ${label ? `“${label.slice(0, 40)}”` : 'something'} off the page.`)
      }
      const before = fresh.filter(o => !o.by).length
      if (before && room.isHost) notice(`${before === 1 ? 'One thing stays' : `${before} things stay`} off this site, as last time. “Clean up” puts ${before === 1 ? 'it' : 'them'} back.`)
      for (const { selector, label } of hides) if (!next.some(o => o.selector === selector) && toldOff.delete(`${at} ${selector}`)) notice(`${label ? `“${label.slice(0, 40)}”` : 'Something'} is back on the page.`)
      hides = next
      paintLook()
    },
    onRefused: button => notice(`Answered a cookie box with “${button.slice(0, 40)}”.`),
    onMatch: (device, same) => {
      if (same === false) {
        notice(`${nick(device)} sees something else than you.`, room.isHost
          ? { label: 'Mirror my view', run: () => { room.setMirror(true); notice('Switched to Mirror mode so everyone sees your exact page.') } }
          : { label: 'Bring everyone here', run: () => gatherButton.click() })
      } else if (same && tellSamePage !== null && (tellSamePage === '' || tellSamePage === room.page?.head.id)) {
        notice(`${nick(device)} sees the page as you do.`)
        tellSamePage = null
      }
      paint()
    },
    onPicking: box => {
      root.classList.toggle('picking', Boolean(box))
      aim.classList.toggle('hidden', !box)
      pickBanner.classList.toggle('hidden', !box)
      if (box) Object.assign(aim.style, { left: `${box.x}px`, top: `${box.y}px`, width: `${box.width}px`, height: `${box.height}px` })
    },
    onLook: next => { look = next; paintLook() },
    onGuardConfirm: ({ id, guard, label: elLabel }) => {
      requests.querySelector(`[data-id="${CSS_escape(id)}"]`)?.remove()
      const el = h('div', { class: 'request', role: 'alertdialog', 'aria-label': 'Confirm protected action', 'data-id': id },
        h('strong', {}, 'Protected action (Shared Lens Guard)'),
        h('p', {}, `${guard.message}${elLabel ? ` (“${elLabel}”)` : ''}`),
        h('div', { class: 'choices' },
          button('Cancel', 'Cancel this action', () => { el.remove(); room.replyGuard(id, false) }),
          button('Allow once', 'Proceed with this action once', () => { el.remove(); room.replyGuard(id, true) })))
      requests.append(el)
      el.querySelector('button')?.focus()
    },
    onExtensionHostInput: (sessionId, input) => {
      window.postMessage({ __cb_ext_host_input: true, sessionId, input }, '*')
    },
    onMode: () => { applyViewportMatch(); paint() },
    onPresence: () => paint(),
    onSpots: drawPointers,
    onTap: tap,
    onDraw: (who, stroke) => renderStroke(who, stroke.id, stroke.pts, stroke.done),
    onSelected: sel => {
      pendingSelection = sel
      hlBar.classList.toggle('hidden', !sel || Boolean(room.solo) || room.preparing)
    },
    onHighlight: (who, quote) => notice(`${nick(who)} highlighted: “${quote.slice(0, 70)}${quote.length > 70 ? '…' : ''}”`),
    onHandoff: (from, url) => {
      if (!canWrite() || room.isHost) return
      const id = `handoff-${from}`
      requests.querySelector(`[data-id="${CSS_escape(id)}"]`)?.remove()
      const el = h('div', { class: 'request', role: 'alertdialog', 'aria-label': `${nick(from)} wants to hand off sharing`, 'data-id': id },
        h('strong', {}, `${name(from)} wants to hand off sharing to you`),
        h('p', {}, 'Start sharing from your computer — everyone and the shared shortlist stay right here.'),
        h('div', { class: 'choices' },
          button('Share my browser', 'Take over sharing from your computer', () => {
            el.remove()
            handoffUrl = url
            handoffKeepRoom = true
            offering = true
            delete card.dataset.shows
            paint()
          }),
          button('Not now', 'Decline handoff', () => el.remove())))
      requests.append(el)
    },
    onGather: device => notice(`${nick(device)} is showing you something. Scroll to look around by yourself.`),
    onHand: askForControl,
    onHostEnded: reason => {
      requests.replaceChildren()
      lastPage = null
      if (reason) notice(reason)
      paint()
    },
  })

  let recorded = false
  async function lookForRecordings(): Promise<void> {
    const found = (await room.recordings().catch(() => [])).length > 0
    if (found === recorded) return
    recorded = found
    delete card.dataset.shows
    paint()
  }

  let replay: { close(): void } | null = null
  async function showRecordings(): Promise<void> {
    if (replay) return replay.close()
    replay = replayView({ room, name, onClose: () => { replay = null } }, stage)
  }

  async function join(): Promise<void> {
    if (joining) return
    joining = true
    const joined = await room.join(label)
    joining = false
    if (!joined && !destroyed) notice('You could not join. The room may need an invitation.')
    // Where nothing is recorded, joining is only a link to the hoster's tab: no entry to wait for.
    if (room.summary?.live) return paint()
    await room.refresh().catch(() => {})
  }

  function paint(): void {
    if (destroyed) return
    const s = room.summary
    const live = Boolean(s?.host)
    root.classList.toggle('live', live)
    root.setAttribute('aria-busy', String(!ready))
    const usable = (Boolean(room.solo) || (room.mayAct() && canWrite())) && Boolean(room.page) && (!room.preparing || room.isHost)
    address.disabled = !usable
    backButton.disabled = !usable || !room.canBack
    forwardButton.disabled = !usable || !room.canForward
    reloadButton.disabled = !usable
    newTabButton.hidden = !live || Boolean(room.solo) || !usable || room.preparing || room.nav.tabs.length >= 8
    const host = live ? name(s!.host!) : ''
    const kept = s?.live ? ' · not recorded' : ' · recorded'
    if (!live) lastPage = null
    const alone = room.preparing && room.isHost
    const followers = Object.keys(s?.seats ?? {}).filter(d => d !== me && room.isHere(d) && room.followMap.get(d) === me).length
    const mirrorTag = room.mirror ? ' · mirroring' : ''
    status.textContent = !live ? '' : alone ? 'Only you see this. Answer cookie boxes, close pop-ups and sign in, then show it.'
      : room.preparing ? `${host} is getting the page ready`
      : room.filePickerBy ? `${nick(room.filePickerBy)} is picking files on their computer…`
      : room.solo ? 'Just you: the others go on without this' : room.isHost ? (room.host ? `You are sharing${mirrorTag}${followers ? ` · ${followers} following` : ''}${kept}` : 'Your companion is not connected')
      : room.link === 'open' && room.isMember ? `${host} is sharing${mirrorTag}${room.mayAct() ? '' : ' · watching only'}${kept}`
      : room.link === 'none' ? `${host} is sharing${kept}`
      : room.link === 'connecting' ? `Connecting to ${host}…` : `No direct connection to ${host}`
    muteButton.hidden = !room.page
    muteButton.setAttribute('aria-pressed', String(room.muted))
    muteButton.title = room.muted ? 'Unmute videos on this page' : 'Mute videos on this page only for you'
    muteButton.setAttribute('aria-label', muteButton.title)
    muteButton.replaceChildren(icon(room.muted ? 'mute' : 'sound'))
    soloButton.hidden = !room.page || room.preparing || room.mirror
    prepareButton.hidden = !room.isHost || !room.host || !room.page || room.preparing || Boolean(room.solo) || room.mirror
    showButton.hidden = !alone || !room.page
    refuseButton.hidden = !alone || !room.host
    refuseButton.setAttribute('aria-pressed', String(room.refuses))
    if (!alone) requests.querySelector('[data-id="covered"]')?.remove()
    root.classList.toggle('alone', alone)
    soloButton.setAttribute('aria-pressed', String(Boolean(room.solo)))
    root.classList.toggle('solo', Boolean(room.solo))
    catchUpButton.hidden = !room.behind || Boolean(room.solo) || room.mirror
    peopleButton.hidden = !room.isMember
    const pinCount = s?.pins?.length ?? 0
    pinsButton.hidden = !live || !room.isMember || room.preparing
    pinsButton.lastElementChild!.textContent = pinCount ? `Pins (${pinCount})` : 'Pins'
    const activeLensCount = (s?.lenses ?? []).filter(l => l.enabled).length
    lensesButton.hidden = !live || !room.isMember || room.preparing
    lensesButton.lastElementChild!.textContent = activeLensCount ? `Lenses (${activeLensCount})` : 'Lenses'
    const boardCount = s?.board?.length ?? 0
    boardButton.hidden = !live || !room.isMember || room.preparing
    boardButton.lastElementChild!.textContent = boardCount ? `Board (${boardCount})` : 'Board'
    const shared = live && Boolean(room.page) && !room.solo && !room.preparing
    spotlightButton.hidden = !shared || !room.mayAct() || !canWrite()
    spotlightButton.setAttribute('aria-pressed', String(room.spotlight))
    drawButton.hidden = !shared || !room.isMember
    drawButton.setAttribute('aria-pressed', String(drawing))
    matchViewButton.hidden = !shared || room.isHost || !room.hostViewport
    matchViewButton.setAttribute('aria-pressed', String(matchHostView))
    bookmarkButton.hidden = !shared || !room.isMember || Boolean(s?.live) || !room.canRecord
    const whom = room.following ?? leader()
    followButton.hidden = !shared || !whom
    followButton.setAttribute('aria-pressed', String(Boolean(room.following)))
    if (whom) followButton.lastElementChild!.textContent = room.following ? `Following ${nick(whom)}` : `Follow ${nick(whom)}`
    followButton.title = room.following ? 'Stop scrolling along. Scrolling by yourself does that too.' : 'Scroll along with them'
    const present = Object.keys(s?.seats ?? {}).filter(d => room.isHere(d))
    gatherButton.hidden = !shared || !room.mayAct() || !canWrite() || present.length < 2
    handButton.hidden = !shared || room.isHost || room.mayAct() || !canWrite() || room.link !== 'open'
    paintFaces(present)
    paintTabs()
    for (const el of requests.querySelectorAll<HTMLElement>('[data-id^="hand "]')) if (room.mayAct(el.dataset.id!.slice(5))) el.remove()
    recordingsButton.hidden = !recorded
    stopButton.hidden = !room.isHost
    takeOverButton.hidden = !(live && !room.isHost && room.isMember && room.link === 'failed' && canWrite() && !offering)
    const shows = !ready ? '' : !live || offering ? 'invite' : room.isHost && !room.host ? 'reconnect' : !room.isMember ? 'join' : !room.page || room.catching || (room.preparing && !room.isHost) ? 'wait' : ''
    const key = shows === 'wait' ? `wait ${room.link} ${room.preparing} ${room.catching}` : shows === 'join' ? `join ${s?.live}` : shows
    if (card.dataset.shows !== key) {
      card.dataset.shows = key
      card.replaceChildren(...(shows === 'wait' ? [waitCard(host)] : shows === 'join' ? [joinCard(host)] : shows ? [shareCard(shows === 'reconnect')] : []))
      card.classList.toggle('hidden', !shows)
    }
    status.dataset.state = !live ? '' : room.solo || alone ? 'solo' : (room.isHost ? room.host : room.link === 'open') ? 'on' : room.link === 'connecting' ? 'wait' : 'off'
    paintPeople()
    if (!pins.classList.contains('hidden')) paintPins()
    if (!lensesPanel.classList.contains('hidden')) paintLenses()
    if (!boardPanel.classList.contains('hidden')) paintBoard()
    paintLook()
  }

  // ---- Zero-CLI Direct Room-Tab Extension Hosting Bridge ----
  const announceRoomToExtension = (): void => {
    try {
      window.postMessage({ __cb_room_ready: true, roomId: topic, roomUrl: location.href, title: document.title }, '*')
    } catch { /* ignore */ }
  }
  const onExtHostMessage = (ev: MessageEvent): void => {
    if (destroyed || ev.source !== window) return
    const d = ev.data as Record<string, unknown> | null
    if (!d || d.__cb_ext_host !== true) return
    if (d.type === 'probe') return announceRoomToExtension()
    if (d.type === 'session-started') {
      notice(`Extension-native tab hosting started (${String(d.hostTitle || d.hostUrl || 'tab')}) — zero CLI required.`)
    } else if (d.type === 'session-stopped') {
      room.stopExtensionHost(String(d.sessionId ?? ''))
      notice('Extension-native tab hosting stopped.')
    } else if (d.type === 'snapshot' && d.snapshot && typeof d.snapshot === 'object') {
      const snap = d.snapshot as { url: string; title?: string; html: string; viewport?: { w: number; h: number }; canvasFrames?: CanvasFrame[]; incremental?: boolean; patches?: Array<{ selector: string; text?: string; attrs?: Record<string, string | null> }> }
      room.acceptExtensionSnapshot(String(d.sessionId ?? 'ext'), snap)
    }
  }
  window.addEventListener('message', onExtHostMessage)
  announceRoomToExtension()

  let lensesShown = ''
  function openLensTrustModal(lens: SharedLens): void {
    const info = inspectSharedLensCapabilities(lens)
    const id = `lens-trust-${lens.id}`
    requests.querySelector(`[data-id="${CSS_escape(id)}"]`)?.remove()
    const sigStatus = h('span', { class: 'small' }, info.signed ? `Signed (${lens.signature?.alg}${lens.signature?.keyId ? ` · key ${lens.signature.keyId.slice(0, 12)}` : ''}) — paste publisher PEM to verify` : 'Unsigned lens (review capabilities carefully)')
    const keyInput = info.signed ? h('input', { type: 'text', class: 'pin-note', placeholder: 'Optional SPKI PEM public key to verify Ed25519 signature' }) as HTMLInputElement : null
    if (keyInput) {
      keyInput.addEventListener('change', () => {
        const pem = keyInput.value.trim()
        if (!pem) return
        void verifySharedLensSignature(lens, pem).then(res => {
          sigStatus.textContent = res.verified ? '✓ Ed25519 signature verified via Web Crypto' : `✗ Signature verification failed (${res.reason || 'invalid'})`
        })
      })
    }
    const badgeRow = h('div', { class: 'lens-badges' }, ...info.badges.map(b => h('span', { class: `lens-badge risk-${b.risk}` }, b.label)))
    const el = h('div', { class: 'request', role: 'alertdialog', 'aria-label': `Review Web Lens ${lens.name}`, 'data-id': id },
      h('strong', {}, `Review Web Lens: ${lens.name}`),
      h('p', {}, lens.description || 'Custom Web Lens'),
      badgeRow,
      sigStatus,
      keyInput,
      h('div', { class: 'choices' },
        button('Preview for me', 'Preview this lens locally without applying to others', () => {
          room.previewLensLocal(lens)
          notice(`Previewing “${lens.name}” locally (only you see it).`)
        }),
        button('Apply for everyone', 'Apply this lens for everyone in the room', () => {
          el.remove()
          void room.applyLens({ ...lens, enabled: true }).then(ok => {
            if (ok) notice(`Applied shared lens “${lens.name}” for everyone.`)
          })
        }),
        button('Cancel', 'Dismiss lens review', () => el.remove())))
    requests.append(el)
    el.querySelector('button')?.focus()
  }

  function paintLenses(): void {
    const current = room.summary?.lenses ?? []
    const key = JSON.stringify([current, canWrite(), room.mayAct()])
    if (key === lensesShown) return
    lensesShown = key
    const byId = new Map<string, SharedLens>(current.map(l => [l.id, l]))
    const shareInput = h('input', { type: 'text', class: 'pin-note', placeholder: 'Paste vitamin-lens://v1/… link to audit & apply' }) as HTMLInputElement
    const importForm = h('form', { class: 'pin-form' }, shareInput, h('button', { type: 'submit', class: 'primary' }, 'Inspect'))
    importForm.addEventListener('submit', ev => {
      ev.preventDefault()
      const decoded = decodeSharedLens(shareInput.value.trim())
      if (!decoded) return notice('Could not decode that Web Lens link.')
      shareInput.value = ''
      closePopovers()
      openLensTrustModal(decoded)
    })
    const syncVitaminBtn = button('Sync from Vitamin', 'Pull lenses from local Vitamin Browser daemon (127.0.0.1:47821)', () => {
      void fetch('http://127.0.0.1:47821/v1/sliverback/lenses', { signal: AbortSignal.timeout(2000) })
        .then(r => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))))
        .then((data: { lenses?: Array<{ lens?: SharedLens; enabled?: boolean }> }) => {
          const found = (data.lenses ?? []).filter(x => x.lens && x.enabled)
          if (!found.length) return notice('Connected to Vitamin, but no lenses are currently enabled there.')
          for (const item of found) if (item.lens) void room.applyLens({ ...item.lens, enabled: true })
          notice(`Synced ${found.length} active lens(es) from Vitamin Browser.`)
        })
        .catch(() => notice('Local Vitamin daemon not reachable on 127.0.0.1:47821 (paste a vitamin-lens:// link instead).'))
    })
    const customLenses = current.filter(l => !BUILT_IN_SHARED_LENSES.some(b => b.id === l.id))
    const mayEdit = room.mayAct() && canWrite()
    const row = (preset: SharedLens, removable: boolean): HTMLElement => {
      const liveLens = byId.get(preset.id)
      const on = Boolean(liveLens?.enabled)
      const effective = liveLens ?? preset
      const caps = inspectSharedLensCapabilities(effective)
      return h('div', { class: 'pin-item' },
        h('div', { class: 'pin-main' },
          h('strong', {}, `${effective.name}${on ? ' · active' : ''}`),
          h('span', { class: 'small' }, effective.description),
          h('div', { class: 'lens-badges' }, ...caps.badges.map(b => h('span', { class: `lens-badge risk-${b.risk}` }, b.label)))),
        h('div', { class: 'pin-actions' },
          mayEdit ? button(on ? 'Off' : 'On', on ? `Disable ${effective.name} for everyone` : `Enable ${effective.name} for everyone`, () => {
            if (liveLens) void room.toggleLens(effective.id, !on)
            else void room.applyLens({ ...preset, enabled: true })
          }) : null,
          button('Copy link', `Copy vitamin-lens:// share link to keep ${effective.name} in Vitamin Browser`, () => {
            const link = encodeSharedLens(effective)
            void navigator.clipboard?.writeText(link).then(() => notice(`Copied ${effective.name} link for Vitamin Browser.`)).catch(() => notice(link))
          }),
          mayEdit && removable ? button('×', `Remove ${effective.name}`, () => void room.removeLens(effective.id)) : null))
    }
    lensesPanel.replaceChildren(
      h('div', { class: 'board-bar' }, h('strong', {}, 'Shared Web Lenses (Co-Adapted View)'), ...(mayEdit ? [syncVitaminBtn] : [])),
      h('span', { class: 'small' }, 'Every participant sees active lenses immediately. Inspect capability badges before applying external links.'),
      ...BUILT_IN_SHARED_LENSES.map(p => row(p, false)),
      ...customLenses.map(c => row(c, true)),
      ...(mayEdit ? [importForm] : []),
    )
  }

  let boardShown = ''
  function paintBoard(): void {
    const raw = room.summary?.board ?? []
    boardPanel.classList.toggle('expanded', boardExpanded)
    const key = JSON.stringify([raw, boardSort, boardQuery, boardExpanded, Boolean(room.page), room.mayAct(), canWrite()])
    if (key === boardShown) return
    boardShown = key
    const shown = sortBoardCards(filterBoardCards(raw, { query: boardQuery }), boardSort)
    const searchInput = h('input', { type: 'search', class: 'pin-note', placeholder: 'Filter cards…', value: boardQuery }) as HTMLInputElement
    searchInput.addEventListener('input', () => { boardQuery = searchInput.value; boardShown = ''; paintBoard() })
    const sortSel = h('select', { 'aria-label': 'Sort board' },
      ...([['votes', 'Top voted'], ['price-asc', 'Price ↑'], ['price-desc', 'Price ↓'], ['rating', 'Rating'], ['recent', 'Recent']] as Array<[BoardSortBy, string]>).map(([v, t]) => h('option', { value: v, ...(boardSort === v ? { selected: true } : {}) }, t))) as HTMLSelectElement
    sortSel.addEventListener('change', () => { boardSort = sortSel.value as BoardSortBy; boardShown = ''; paintBoard() })
    const download = (filename: string, content: string, mime: string): void => {
      const a = document.createElement('a')
      a.href = URL.createObjectURL(new Blob([content], { type: mime }))
      a.download = filename
      a.click()
      setTimeout(() => URL.revokeObjectURL(a.href), 2000)
    }
    const toolbar = h('div', { class: 'board-bar' },
      button('Clip card', 'Click any listing, flight, or item on the page to add it to this comparison board', () => {
        closePopovers()
        pickBannerText.textContent = 'Click any listing, flight, or card on the page to clip it to the Board.'
        room.pick(true, 'clip')
        root.classList.add('picking')
        pickBanner.classList.remove('hidden')
        room.page?.sandbox.element.focus({ preventScroll: true })
        notice('Click any card to clip it to the Synthesis Board. Escape cancels.')
      }, 'plus'),
      button(boardExpanded ? 'Compact' : 'Side-by-side', 'Toggle full-stage side-by-side comparison grid', () => {
        boardExpanded = !boardExpanded
        boardShown = ''
        paintBoard()
      }, 'fit'),
      searchInput,
      sortSel,
      ...(raw.length ? [
        button('CSV', 'Export comparison board as CSV', () => download('synthesis-board.csv', exportBoardCsv(shown), 'text/csv'), 'export'),
        button('JSON', 'Export comparison board as JSON', () => download('synthesis-board.json', exportBoardJson(shown), 'application/json')),
      ] : []),
    )
    const cardsGrid = h('div', { class: boardExpanded ? 'board-grid' : 'board-list' },
      ...(shown.length ? shown.map(card => {
        const score = scoreOfCard(card)
        const myVote = card.votes?.[me]
        const meta = [card.site, card.price, card.rating !== undefined ? `★ ${card.rating}` : ''].filter(Boolean).join(' · ')
        const attrEntries = Object.entries(card.attributes ?? {}).slice(0, 6)
        return h('div', { class: 'board-card' },
          card.image ? h('img', { class: 'board-thumb', src: card.image, alt: card.title, loading: 'lazy', referrerpolicy: 'no-referrer' }) : null,
          h('div', { class: 'pin-main' },
            h('strong', {}, card.title),
            meta ? h('span', { class: 'small' }, meta) : null,
            attrEntries.length ? h('div', { class: 'lens-badges' }, ...attrEntries.map(([k, v]) => h('span', { class: 'lens-badge risk-low' }, `${k}: ${v}`))) : null,
            card.snippet ? h('span', { class: 'small' }, card.snippet.slice(0, 120)) : null,
            card.notes ? h('span', { class: 'small' }, `Note: ${card.notes}`) : null),
          h('div', { class: 'pin-actions' },
            button(`▲ ${score}`, myVote === 1 ? 'Remove upvote' : 'Upvote', () => void room.voteBoardCard(card.id, 1)),
            button('Note', 'Add or edit shared comparison note', () => {
              const nextNote = window.prompt(`Shared note for “${card.title}”:`, card.notes || '')
              if (nextNote !== null) void room.noteBoardCard(card.id, nextNote.trim())
            }),
            button('Jump', 'Jump back to this item on its source tab', () => { room.jumpToBoardCard(card); closePopovers() }),
            card.addedBy === me || room.isHost ? button('×', `Remove ${card.title}`, () => void room.removeBoardCard(card.id)) : null))
      }) : [h('span', { class: 'small' }, 'Click “Clip card” to pull rentals, flights, restaurants, or posts from different tabs into one side-by-side comparison board.')]),
    )
    boardPanel.replaceChildren(
      h('strong', {}, 'Synthesis Board (Cross-Site Compare)'),
      toolbar,
      cardsGrid,
    )
  }

  let pinsShown = ''
  function paintPins(): void {
    const list = room.summary?.pins ?? []
    const now = JSON.stringify([list, Boolean(room.page), room.mayAct(), canWrite()])
    if (now === pinsShown) return
    pinsShown = now
    const mayOpen = room.mayAct() && canWrite()
    const noteInput = h('input', { type: 'text', class: 'pin-note', placeholder: 'Optional note (e.g. “Best balcony!”)', maxlength: 120 }) as HTMLInputElement
    const pinForm = h('form', { class: 'pin-form' },
      noteInput,
      h('button', { type: 'submit', class: 'primary' }, 'Pin this page'))
    pinForm.addEventListener('submit', ev => {
      ev.preventDefault()
      void room.pinCurrent(noteInput.value.trim()).then(ok => {
        if (ok) { noteInput.value = ''; notice('Pinned to the shared shortlist.') }
      })
    })
    pins.replaceChildren(
      pinForm,
      ...(list.length ? list.slice().reverse().map(item => {
        const voted = item.votes.includes(me)
        return h('div', { class: 'pin-item' },
          h('div', { class: 'pin-main' },
            h('strong', {}, item.title),
            item.note ? h('span', { class: 'small' }, item.note) : null,
            h('span', { class: 'small' }, `Pinned by ${nick(item.by)}`)),
          h('div', { class: 'pin-actions' },
            button(`👍 ${item.votes.length}`, voted ? 'Remove your vote' : 'Vote for this option', () => void room.votePin(item.id)),
            mayOpen ? button('Open', `Open ${item.title} in a shared tab`, () => { room.openTab(item.url); closePopovers() }) : null,
            item.by === me || room.isHost ? button('×', `Remove ${item.title} from shortlist`, () => void room.unpin(item.id)) : null))
      }) : [h('span', { class: 'small' }, 'Pin vacation rentals, flights, posts, or albums here to compare and vote together.')]),
    )
  }

  let tabsShown = ''
  function paintTabs(): void {
    const tabs = room.nav.tabs
    const visible = Boolean(room.summary?.host) && !room.solo && !room.preparing && tabs.length > 1
    tabBar.classList.toggle('hidden', !visible)
    if (!visible) return
    const maySwitch = room.mayAct() && canWrite()
    const key = JSON.stringify([tabs, maySwitch])
    if (key === tabsShown) return
    tabsShown = key
    tabBar.replaceChildren(
      ...tabs.map(t => h('div', { class: `tab${t.active ? ' active' : ''}`, role: 'tab', 'aria-selected': String(t.active) },
        h('button', {
          type: 'button', class: 'tab-pick', title: `${t.title} — ${t.url}`, disabled: !maySwitch && !t.active,
          onclick: () => { if (!t.active) room.switchTab(t.id) },
        }, t.title || t.url),
        maySwitch && tabs.length > 1 ? h('button', {
          type: 'button', class: 'tab-close', title: `Close ${t.title}`, 'aria-label': `Close ${t.title}`,
          onclick: (ev: Event) => { ev.stopPropagation(); room.closeTab(t.id) },
        }, icon('close')) : null)),
      ...(maySwitch && tabs.length < 8 ? [h('button', {
        type: 'button', class: 'tab-add', title: 'Open a new shared tab', 'aria-label': 'Open a new shared tab',
        onclick: () => room.openTab(),
      }, icon('plus'))] : []),
    )
  }

  let facesShown = ''
  function paintFaces(present: string[]): void {
    const all = present.map(d => `${d}${nick(d)}`).join()
    if (all === facesShown) return
    facesShown = all
    const some = present.slice(0, 4)
    faces.replaceChildren(...some.map(avatar), h('span', { class: 'many' }, present.length > some.length ? `+${present.length - some.length}` : `${present.length} here`))
  }

  let hides: Hide[] = []
  /** By site and selector: what this person was told is off. */
  const toldOff = new Set<string>()
  let cleanShown = ''
  /** Never over the page unasked: what is offered here may cover the very button that closes it. */
  function paintLook(): void {
    const shown = Boolean(room.page && !room.solo && room.mayAct() && canWrite() && room.isMember) && (!room.preparing || room.isHost)
    cleanButton.hidden = !shown
    if (!shown) {
      leftovers.classList.add('hidden')
      cleanButton.setAttribute('aria-expanded', 'false')
    }
    const items = (look?.leftovers ?? []).filter(i => i.text)
    const scrollLocked = Boolean(look?.scrollLocked)
    cleanButton.classList.toggle('found', items.length > 0 || scrollLocked)
    // Only when something changed: a list that is open must not change under someone's hand.
    const now = JSON.stringify([items, hides, scrollLocked])
    if (now === cleanShown) return
    cleanShown = now
    leftovers.replaceChildren(
      button('Point at something', 'Point at something on the page to take it off for everyone', () => {
        closePopovers()
        pickBannerText.textContent = 'Click anything on the page to hide it for everyone.'
        room.pick(true, 'hide')
        root.classList.add('picking')
        pickBanner.classList.remove('hidden')
        room.page?.sandbox.element.focus({ preventScroll: true })
        notice('Click what should go. Escape cancels.')
      }, 'pointer'),
      button('Blur something', 'Point at sensitive info (email, booking ref, balance) to blur it without breaking layout', () => {
        closePopovers()
        pickBannerText.textContent = 'Click anything on the page to blur it for everyone.'
        room.pick(true, 'blur')
        root.classList.add('picking')
        pickBanner.classList.remove('hidden')
        room.page?.sandbox.element.focus({ preventScroll: true })
        notice('Click what to blur. Escape cancels.')
      }, 'blur'),
      ...(scrollLocked ? [button('Unlock scrolling', 'Allow scrolling again when an overlay froze the page', () => {
        room.unlockScroll()
        closePopovers()
      }, 'unlock')] : []),
      ...(items.length ? [h('span', { class: 'small' }, scrollLocked ? 'This lies over the page and keeps it from scrolling:' : 'This lies over the page:')] : []),
      ...items.map(item => h('div', { class: 'leftover' }, h('span', {}, item.text),
        button('Take off', `Take “${item.text}” off for everyone`, () => room.hide(item.selector, item.text)))),
      ...(hides.length ? [h('span', { class: 'small' }, 'Taken off / blurred:')] : []),
      ...hides.map(item => h('div', { class: 'leftover' }, h('span', {}, `${item.label || 'Something without words'}${item.mode === 'blur' ? ' (blurred)' : ''}`),
        button('Put back', `Put “${item.label}” back for everyone`, () => room.hide(item.selector, item.label, false)))),
    )
  }

  const waitCard = (host: string): HTMLElement => room.link === 'failed'
    ? h('div', { class: 'card' }, h('h3', {}, `No direct connection to ${host}`), h('p', {}, links
      ? 'The page comes straight from their computer, and it cannot be reached from here right now. Trying again.'
      : 'This room has no direct links between its members, and a shared page needs one.'))
    : room.preparing && !room.isHost ? h('div', { class: 'card' }, h('h3', {}, `${host} is getting the page ready`), h('p', {}, 'It opens here by itself once they show it.'))
    : room.catching ? h('div', { class: 'card' }, h('h3', {}, `Opening the page as ${host} has it…`))
    : h('div', { class: 'card' }, h('h3', {}, room.isHost ? 'Opening the page…' : `Connecting to ${host}…`))

  const joinCard = (host: string): HTMLElement => canWrite()
    ? h('div', { class: 'card' }, h('h3', {}, `${host} is sharing a browser`),
      h('p', {}, room.summary?.live ? 'This is not recorded. What you click and type goes to the people taking part, and nowhere else.'
        : roomIsPublic() ? 'This is recorded, and this room is public: the page and what you click and type in it are kept in its history, which anyone with the link can read.' : 'This is recorded: the page and what you click and type in it are kept in this room’s history.'),
      h('button', { type: 'button', class: 'primary', onclick: () => void join() }, 'Join in'))
    : h('div', { class: 'card' }, h('h3', {}, `${host} is sharing a browser`), h('p', {}, 'You can read this room but not take part in it, so the page does not open for you.'), recordingsLink())

  const recordingsLink = (): HTMLElement | null => (recorded ? button('Recordings', 'Recordings of pages that were shared here', () => void showRecordings()) : null)

  function shareCard(reconnect: boolean): HTMLElement {
    if (!canWrite()) return h('div', { class: 'card' }, h('h3', {}, 'No one is sharing a browser'), h('p', {}, 'When someone does, the page appears here.'), recordingsLink())
    const code = h('input', { class: 'code', inputmode: 'numeric', placeholder: '0000 0000', 'aria-label': 'Pairing code', autocomplete: 'one-time-code' }) as HTMLInputElement
    // Clean up pasted strings such as "Code: 1234 5678" or trailing spaces.
    code.addEventListener('input', () => {
      const digits = code.value.replace(/\D/g, '').slice(0, 8)
      const formatted = digits.length > 4 ? `${digits.slice(0, 4)} ${digits.slice(4)}` : digits
      if (code.value !== formatted) code.value = formatted
    })
    const port = h('input', { class: 'port', inputmode: 'numeric', value: '4174', 'aria-label': 'Port' }) as HTMLInputElement
    // An app may tell people a command of its own, which names no site.
    const names = !reconnect && command.includes(EXAMPLE)
    const site = h('input', { class: 'site', type: 'text', inputmode: 'url', spellcheck: false, autocomplete: 'off', autocapitalize: 'off', placeholder: 'example.com', 'aria-label': 'Site to start with', value: handoffUrl }) as HTMLInputElement
    const signIn = h('select', { 'aria-label': 'Your account there' }, ...([['none', 'Signed out'], ['read-only', 'Signed in, only to look'], ['interactive', 'Signed in, and it may be used']] satisfies Array<[SignIn, string]>).map(([v, t]) => h('option', { value: v }, t))) as HTMLSelectElement
    const line = h('code', {}, command)
    const launchBtn = button('Launch app', 'Open tendril automatically (needs `tendril share install-handler`)', () => {
      const uri = shareUri(site.value || EXAMPLE, signIn.value as SignIn, Number(port.value) || 4174)
      if (!uri) return notice('Enter a website first.')
      window.location.href = uri
      setTimeout(() => void probe(), 2000)
    }, 'share')
    const signInNote = h('p', { class: 'small' })
    const go = h('button', { type: 'submit', class: 'primary' }, 'Start sharing') as HTMLButtonElement
    const watch = h('input', { type: 'checkbox' }) as HTMLInputElement
    const way = (value: string, checked: boolean, title: string, text: string): HTMLElement => h('label', { class: 'way' },
      h('input', { type: 'radio', name: 'record', value, checked, disabled: value === 'no' && !room.canGoLive }), h('span', {}, h('strong', {}, title), h('br'), text))
    const once = h('fieldset', { class: 'ways' },
      way('yes', true, 'Record it', room.canRecord ? 'The page and everything done on it are kept in this room’s history. Anyone who can read the room can play it back.' : 'Everything done on the page is kept in this room’s history. This app cannot keep the page itself, so it cannot be played back.'),
      way('no', false, 'Do not record', room.canGoLive ? 'Nothing goes into the history. It exists only between the people taking part, and ends when you stop.' : 'This room has no live connection between its members, which this needs.'))
    const recorded = (): boolean => (once.querySelector('input[value=yes]') as HTMLInputElement).checked
    const compose = (): void => {
      const mode = signIn.value as SignIn
      line.textContent = shareCommand(command, site.value, mode) ?? command
      signInNote.textContent = mode === 'none' ? '' : `A window opens for you to sign in. Everyone here then sees what your account sees${mode === 'read-only' ? '. Posting and changing things there is blocked.' : ', and what others submit asks you first.'}`
      if (mode !== 'none' && !shareCommand(command, site.value, mode)) signInNote.textContent = 'Name the site first.'
      // Signed-in accounts and private photo libraries default safely to unrecorded when live mode is available.
      if (mode !== 'none' && room.canGoLive) (once.querySelector('input[value=no]') as HTMLInputElement).checked = true
    }
    site.addEventListener('input', compose)
    signIn.addEventListener('change', compose)
    // Return here means "done with the address", not "share".
    site.addEventListener('keydown', ev => { if (ev.key === 'Enter') ev.preventDefault() })
    const presets = names ? h('div', { class: 'presets' }, ...([
      ['Plan a trip', 'airbnb.com', 'none'],
      ['Maps', 'maps.google.com', 'none'],
      ['Flights', 'google.com/travel/flights', 'none'],
      ['Social feed', 'instagram.com', 'read-only'],
      ['Photos', 'photos.google.com', 'interactive'],
    ] satisfies Array<[string, string, SignIn]>).map(([labelText, target, mode]) =>
      h('button', {
        type: 'button', class: 'preset', onclick: () => {
          site.value = target
          signIn.value = mode
          compose()
        },
      }, labelText))) : null
    const problem = h('p', { class: 'problem', role: 'alert' })
    const copy = (): void => {
      const failed = (): void => {
        getSelection()?.selectAllChildren(line)
        notice('Your browser does not let this page copy. The command is selected: copy it by hand.')
      }
      if (!navigator.clipboard) return failed()
      navigator.clipboard.writeText(line.textContent!).then(() => notice('Copied'), failed)
    }
    // Probe localhost to see if the companion is already running on this computer.
    const detected = h('div', { class: 'detected hidden', role: 'status' })
    const probe = async (): Promise<void> => {
      const p = Number(port.value) || 4174
      try {
        const res = await fetch(`http://127.0.0.1:${p}/status`, { signal: AbortSignal.timeout(600) })
        if (!res.ok) throw new Error('no')
        const info = await res.json() as { ok?: boolean; url?: string; browser?: string; paired?: boolean }
        if (!info.ok || destroyed) return
        let hostText = ''
        try { if (info.url) hostText = new URL(info.url).hostname } catch { /* ignore */ }
        detected.replaceChildren(
          h('strong', {}, 'Companion ready on this computer'),
          h('span', {}, `${hostText ? ` (${hostText})` : ''} — enter the 8-digit code below.`),
        )
        detected.classList.remove('hidden')
      } catch {
        detected.classList.add('hidden')
      }
    }
    void probe()
    port.addEventListener('change', () => void probe())
    const el = h('form', { class: 'card' },
      h('h3', {}, reconnect ? 'Reconnect your browser' : 'Share a browser with everyone here'),
      h('p', {}, reconnect ? 'The program on your computer still has the page. Enter the same code to go on.' : 'Plan a trip, browse rentals and maps, review feeds, or help someone organize photos together: everyone gets the same live page, sees where others point, and can click and type.'),
      detected,
      h('ol', {},
        names ? h('li', {}, h('div', { class: 'where' }, h('label', {}, 'Start at ', site), h('label', {}, 'as ', signIn)), presets, signInNote) : null,
        h('li', {}, reconnect ? 'If it is no longer running, start it again: ' : 'Start the companion on your computer (1-click if installed, or run in terminal):', h('div', { class: 'command' }, line, button('Copy', 'Copy the command', copy), names ? launchBtn : null)),
        h('li', {}, 'Enter the code it prints: ', code, h('details', {}, h('summary', {}, 'Port'), port))),
      once,
      h('label', { class: 'option' }, watch, ' Others may only watch and point until I let them click and type'),
      roomIsPublic() === false ? null : h('label', { class: 'warn' }, h('input', { type: 'checkbox', required: true }), roomIsPublic()
        ? ' This room is public. Anyone who joins sees the page I share, and what is recorded stays readable for everyone.'
        : ' This room may be public. If it is, anyone who joins sees the page I share, and what is recorded stays readable for everyone.'),
      h('p', { class: 'small' }, 'Only you see the page at first. Answer its cookie box, close what is in the way, sign in if you like, and then show it to everyone. They get it as you left it. Passwords and card fields stay on your computer.'),
      go, problem, recordingsLink(),
      h('details', { class: 'more-info' }, h('summary', {}, 'Privacy & requirements'),
        h('p', { class: 'small' }, 'What you type into password and card fields is never sent or recorded, and only you can fill them in. If you sign in, what the site then shows is part of the page. You need Node.js 22 or later, and Chrome, Edge or Firefox to share.')))
    if (handoffUrl) compose()
    el.addEventListener('submit', ev => {
      ev.preventDefault()
      go.disabled = true
      problem.textContent = ''
      room.startHosting({ url: `ws://127.0.0.1:${Number(port.value) || 4174}`, code: code.value, newcomers: watch.checked ? 'viewer' : 'controller', label, record: recorded(), keepRoom: handoffKeepRoom })
        .then(() => { offering = false; handoffUrl = ''; handoffKeepRoom = false; paint() }, (err: Error) => {
          problem.textContent = err.message
          go.disabled = false
        })
    })
    return el
  }

  const CSS_escape = (s: string): string => globalThis.CSS.escape(s)

  /** Better than the site's own refusal, which looks like a fault of the share. */
  function addAway(url: string): void {
    const { host } = new URL(url)
    const close = (): void => el.remove()
    const el = h('div', { class: 'request away', role: 'alertdialog', 'aria-label': `${host} can’t be shared` },
      h('strong', {}, `${host} can’t be shared`),
      h('p', {}, `The site does not let a shared browser in.${room.isHost ? ' If it asks something in the window that the companion opened, answer it there and try again.' : ''} In your own browser it opens as usual, only for you.`),
      h('div', { class: 'choices' },
        room.isHost ? button('Mirror my view instead', `Stream a live static view of ${host} from your browser`, () => { close(); room.setMirror(true, url) }, 'mirror') : null,
        button('Open in my browser', `Open ${host} in a new tab, only for you`, () => { window.open(url, '_blank', 'noopener,noreferrer'); close() }),
        room.solo || room.mayAct() ? button('Try again', `Ask ${host} again`, () => { close(); room.open(url) }) : null,
        button('Close', 'Close', close)))
    requests.querySelector('.away')?.remove()
    requests.append(el)
  }

  function addRequest(a: Approval): void {
    const decide = (decision: ApprovalDecision) => (): void => {
      room.decide(a.id, decision)
      requests.querySelector(`[data-id="${CSS_escape(a.id)}"]`)?.remove()
    }
    const { hostname } = new URL(a.origin)
    const mine = personal.some(({ site }) => hostname === site || hostname.endsWith(`.${site}`))
    requests.append(h('div', { class: 'request', role: 'alertdialog', 'aria-label': `${nick(a.author)} wants to submit something`, 'data-id': a.id },
      h('strong', {}, `${name(a.author)} wants to submit something to ${hostname}`),
      h('p', {}, mine ? 'It would be sent as you, with your account there: a message, a booking or a setting, for example.' : 'A form, a message or a setting, for example. It would be sent from your computer.'),
      h('details', {}, h('summary', {}, 'What exactly'), h('code', {}, `${a.method} ${a.url}`)),
      h('div', { class: 'choices' }, button('Allow once', 'Allow once', decide('once')), button('Always allow here', `Allow everything on ${a.origin} while you share`, decide('origin')), button('Deny', 'Deny', decide('deny')))))
  }

  const setRole = (member: string, role: SeatRole): Promise<boolean> => room.write('seat', { member, role })

  /** Someone who watches wants to click and type. */
  function askForControl(device: string): void {
    const id = `hand ${device}`
    if (room.mayAct(device) || requests.querySelector(`[data-id="${CSS_escape(id)}"]`)) return
    const el = h('div', { class: 'request', role: 'alertdialog', 'aria-label': `${nick(device)} asks for control`, 'data-id': id },
      h('strong', {}, `${name(device)} would like to click and type`),
      h('div', { class: 'choices' }, button('Give control', `Let ${nick(device)} click and type`, () => { el.remove(); void setRole(device, 'controller') }), button('Not now', 'Not now', () => el.remove())))
    requests.append(el)
  }

  let peopleShown = ''
  function paintPeople(): void {
    const seats = Object.entries(room.summary?.seats ?? {})
    const hosting = Boolean(room.isHost && room.host)
    const currentOrigin = (() => { try { return room.page ? new URL(room.page.head.url).origin : '' } catch { return '' } })()
    // Only when something changed: a list that is open must not close under someone's hand.
    const now = JSON.stringify([seats.map(([d, s]) => [d, name(d), s.role, room.isHere(d), room.matches.get(d), room.followMap.get(d)]), hosting, room.following, room.pointing, room.direct, room.mirror, room.compress, personal, trustedOrigins, currentOrigin, Boolean(room.page), Boolean(room.solo)])
    if (now === peopleShown) return
    peopleShown = now
    const rank = (d: string): number => (d === me ? 0 : d === room.summary?.host ? 1 : room.isHere(d) ? 2 : 3)
    const role = (device: string, seat: { role: SeatRole }): HTMLElement => hosting && device !== me
      ? h('select', { 'aria-label': `What ${nick(device)} may do`, onchange: (ev: Event) => void setRole(device, (ev.target as HTMLSelectElement).value as SeatRole) },
        ...([['controller', 'Can click and type'], ['viewer', 'Watch only']] satisfies Array<[SeatRole, string]>).map(([v, t]) => h('option', { value: v, selected: v === seat.role }, t)))
      : h('span', { class: 'small' }, device === room.summary?.host ? 'shares the page' : seat.role === 'viewer' ? 'watches' : 'can click and type')
    const followBadge = (device: string): HTMLElement | null => {
      if (device === me || !room.isHere(device)) return null
      const target = room.followMap.get(device)
      if (!target) return null
      return h('span', { class: 'small' }, target === me ? 'following you' : `following ${nick(target)}`)
    }
    const currentHost = currentOrigin ? new URL(currentOrigin).hostname : ''
    people.replaceChildren(
      ...seats.sort(([a], [b]) => rank(a) - rank(b)).map(([device, seat]) => h('div', { class: 'person' }, avatar(device),
        h('label', {}, h('span', { class: 'name' }, device === me ? `${nick(device)} (you)` : name(device)), ' ', role(device, seat)),
        followBadge(device),
        hosting && room.matches.has(device) ? h('span', { class: 'small' }, room.matches.get(device) ? 'sees what you see' : 'sees something else') : null,
        device === me || !room.page || room.solo ? null : !room.isHere(device) ? h('span', { class: 'small' }, 'away')
          : button(room.following === device ? 'Following' : 'Follow', room.following === device ? `Stop following ${nick(device)}` : `Scroll along with ${nick(device)}`, () => room.follow(room.following === device ? null : device)),
        hosting && device !== me && room.isHere(device) ? button('Hand off', `Invite ${nick(device)} to take over sharing`, () => {
          room.handoffTo(device)
          notice(`Invited ${nick(device)} to take over sharing.`)
        }) : null)),
      ...(seats.length < 2 ? [h('span', { class: 'small' }, 'No one else is here yet.')] : []),
      h('label', { class: 'setting' }, h('input', { type: 'checkbox', checked: room.pointing, onchange: (ev: Event) => room.setPointing((ev.target as HTMLInputElement).checked) }), ' The others see where I point'),
      ...(hosting ? [
        h('label', { class: 'setting', title: 'Saves your upload. The site then sees their internet addresses, and which app they use. What needs your cookies still goes through you.' },
          h('input', { type: 'checkbox', checked: room.direct, onchange: (ev: Event) => room.setDirect((ev.target as HTMLInputElement).checked) }),
          ' Others load public parts of the page straight from the site'),
        h('label', { class: 'setting', title: 'Streams your exact live page without running site scripts on guests’ tabs. Great for personalized social feeds and strict sites.' },
          h('input', { type: 'checkbox', checked: room.mirror, onchange: (ev: Event) => room.setMirror((ev.target as HTMLInputElement).checked) }),
          ' Mirror my exact view (for strict sites & social feeds)'),
        h('label', { class: 'setting', title: 'Downscales large >250kB photos to crisp WebP before sending. Saves up to 90% upload on 4K photo libraries.' },
          h('input', { type: 'checkbox', checked: room.compress, onchange: (ev: Event) => room.setCompress((ev.target as HTMLInputElement).checked) }),
          ' Data saver: compress large photos before sending'),
      ] : []),
      ...(hosting && currentOrigin && !trustedOrigins.includes(currentOrigin) ? [h('label', { class: 'setting', title: 'Helpful when someone is actively helping you organize photos or book a trip here. You can turn this off anytime.' },
        h('input', { type: 'checkbox', checked: false, onchange: (ev: Event) => room.trustOrigin(currentOrigin, (ev.target as HTMLInputElement).checked) }),
        ` Allow others to submit on ${currentHost} without asking`)] : []),
      ...(hosting && trustedOrigins.length ? [
        h('span', { class: 'small' }, 'Allowed without asking:'),
        ...trustedOrigins.map(origin => h('div', { class: 'leftover' },
          h('span', {}, (() => { try { return new URL(origin).hostname } catch { return origin } })()),
          button('Revoke', `Ask again before others submit to ${origin}`, () => room.trustOrigin(origin, false)))),
      ] : []),
      ...personal.map(({ site, open }) => h('label', { class: 'setting', title: 'Their pages then load fully. Someone who tampers with their own could read anything your account shows there.' },
        h('input', { type: 'checkbox', checked: open, onchange: (ev: Event) => room.lend(site, (ev.target as HTMLInputElement).checked) }),
        ` Others’ pages may load from ${site} with your account`)))
  }

  async function begin(): Promise<void> {
    for (let i = 0; !destroyed; i++) {
      try {
        try {
          const seen = await session.groups?.visibility?.(topic)
          if (seen) reach = seen.public === true
        } catch { /* stays unknown: the card then warns */ }
        await room.refresh()
        break
      } catch (err) {
        // A device that just joined has not received the room's topics yet.
        if (i >= 40 || !/UNKNOWN_TOPIC/.test(String(err))) throw err
        await session.sync?.()
        await new Promise(r => setTimeout(r, 250))
      }
    }
    ready = true
    paint()
  }
  paint()
  begin().catch((err: Error) => {
    if (destroyed) return
    root.setAttribute('aria-busy', 'false')
    card.classList.remove('hidden')
    card.replaceChildren(h('div', { class: 'card' }, h('h3', {}, 'The shared browser is not set up in this room'), h('p', {}, err.message)))
  })

  return {
    update: paint,
    fit() {},
    focus: () => (room.page ? room.shown!.sandbox.element : root).focus({ preventScroll: true }),
    traffic: () => ({ sent: room.channel?.sentBytes ?? 0, received: room.channel?.receivedBytes ?? 0 }),
    destroy() {
      if (destroyed) return
      destroyed = true
      window.removeEventListener('message', onExtHostMessage)
      resizeObserver?.disconnect()
      for (const { idle } of marks.values()) clearTimeout(idle)
      for (const { timer } of strokes.values()) if (timer) clearTimeout(timer)
      replay?.close()
      room.close()
      root.remove()
    },
  }
}
