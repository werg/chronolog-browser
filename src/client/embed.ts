// SPDX-License-Identifier: MIT
// `chronolog-browser/viewer`: a shared browser as a view inside another app's room (a call, a
// Desktop window), over that room's own session and direct links.
//
//   const view = mountSharedBrowser(element, { session, links: attachment.rtc })
//   view.destroy()
import { EXAMPLE, shareCommand, toAddress, type SignIn } from './address.js'
import { h, icon, type IconName } from './dom.js'
import type { PeerLinks } from './peers.js'
import { Room, type PersonalSite, type RoomSession } from './room.js'
import { replayView } from './replay-view.js'
import type { Approval, ApprovalDecision, Hide, SeatRole } from '../types.js'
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
  /** Topic the application binds the reducer to (`chronolog-browser/domain`). */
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
  command = `npx chronolog-browser share ${EXAMPLE}`, search = 'https://duckduckgo.com/?q=%s',
}: SharedBrowserOptions): SharedBrowserHandle {
  let destroyed = false
  let ready = false
  /** This person asked to share in place of a hoster who is away. */
  let offering = false
  let joining = false
  let shownUrl = ''
  let reach = publicByLog(session)
  const me = session.publicKeyHex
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
  const address = h('input', { class: 'address', type: 'text', spellcheck: false, autocomplete: 'off', 'aria-label': 'Address', placeholder: 'Search or enter an address', enterkeyhint: 'go' }) as HTMLInputElement
  const form = h('form', { class: 'bar' },
    button('', 'Back', () => room.travel(-1), 'back'), button('', 'Forward', () => room.travel(1), 'forward'), button('', 'Reload', () => room.reload(), 'reload'),
    address) as HTMLFormElement
  const status = h('span', { class: 'status', role: 'status' })
  const soloButton = button('Just me', 'Use the page by yourself for a while. The others see nothing of it, and nothing is submitted.', () => room.setSolo(!room.solo), 'solo')
  const catchUpButton = button('Catch up', 'Someone did something your page does not have. Open it again as it is for the others.', () => room.catchUpNow(), 'reload')
  let personal: PersonalSite[] = []
  const leftovers = h('div', { class: 'leftovers hidden', role: 'region', 'aria-label': 'Leftover overlays' })
  let look: { leftovers: Array<{ selector: string; text: string }>; scrollLocked: boolean; contentHidden: boolean } | null = null
  const cleanButton = button('Clean up', 'Take something off the page for everyone, or put it back', () => {
    cleanButton.setAttribute('aria-expanded', String(!leftovers.classList.toggle('hidden')))
  })
  cleanButton.setAttribute('aria-expanded', 'false')
  leftovers.addEventListener('keydown', ev => {
    if (ev.key !== 'Escape') return
    cleanButton.click()
    cleanButton.focus()
  })
  const people = h('div', { class: 'people hidden' })
  const faces = h('span', { class: 'faces' })
  people.addEventListener('keydown', ev => {
    if (ev.key !== 'Escape') return
    peopleButton.click()
    peopleButton.focus()
  })
  const peopleButton = button('', 'See who is here and who may control the page', () => {
    const shown = !people.classList.toggle('hidden')
    peopleButton.setAttribute('aria-expanded', String(shown))
    paintPeople()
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
  const prepareButton = button('Prepare', 'Have the browser to yourself for a moment: answer a cookie box, sign in, find a page. The others wait until you show it.', () => room.prepare(), 'solo')
  /** After showing a page the hoster hears that it arrived. */
  let tellSame = false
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
    tellSame = true
    void room.showEveryone()
    setTimeout(() => { showButton.disabled = false }, 3000)
  }
  const takeOverButton = button('Share mine instead', 'Share a browser from this computer instead', () => { offering = true; paint() }, 'share')
  const recordingsButton = button('Recordings', 'Recordings of pages that were shared here', () => void showRecordings(), 'recordings')
  const stopButton = button('Stop sharing', 'Stop sharing', () => void room.stopSharing().then(paint), 'stop')
  stopButton.classList.add('stop')
  const requests = h('div', { class: 'requests' })
  const notices = h('div', { class: 'notices', 'aria-live': 'polite' })
  const card = h('div', { class: 'start' })
  /** Around what would go. */
  const aim = h('i', { class: 'aim hidden' })
  const pointers = h('div', { class: 'pointers', 'aria-hidden': 'true' }, aim)
  const stage = h('div', { class: 'stage' }, pointers, leftovers, people, requests, notices, card)
  const root = h('div', { class: 'cb-shared' }, h('style', {}, CSS), h('div', { class: 'top' }, form, peopleButton, soloButton, recordingsButton, stopButton),
    h('div', { class: 'strip' }, status, cleanButton, catchUpButton, takeOverButton, handButton, followButton, gatherButton, prepareButton, refuseButton, showButton), stage)
  container.append(root)

  form.addEventListener('submit', ev => {
    ev.preventDefault()
    if (!address.value.trim()) return
    room.open(toAddress(address.value, search))
    address.blur()
  })

  function notice(message: string): void {
    if ([...notices.children].some(n => n.textContent === message)) return
    const el = h('div', { class: 'notice' }, message)
    notices.append(el)
    while (notices.children.length > 4) notices.firstChild!.remove()
    setTimeout(() => el.remove(), 7000)
  }

  // The whole address at once, as browsers do: it is mostly replaced, seldom edited.
  address.addEventListener('focus', () => address.select())
  address.addEventListener('keydown', ev => {
    if (ev.key !== 'Escape') return
    address.value = shownUrl
    address.blur()
  })

  const setAddress = (url: string): void => {
    shownUrl = url
    if (address.ownerDocument.activeElement !== address && (address.getRootNode() as ShadowRoot).activeElement !== address) address.value = url
  }

  // ---- The others' pointers ----
  interface Mark { el: HTMLElement; idle: ReturnType<typeof setTimeout> | undefined; at: string }
  const marks = new Map<string, Mark>()
  /** A pointer that rests is in the way of what is under it. */
  const REST_MS = 8000
  function drawPointers(spots: Array<{ who: string; x: number; y: number }>): void {
    for (const [who, mark] of marks) {
      if (spots.some(s => s.who === who)) continue
      clearTimeout(mark.idle)
      mark.el.remove()
      marks.delete(who)
    }
    for (const { who, x, y } of spots) {
      let mark = marks.get(who)
      if (!mark) {
        const el = h('div', { class: 'pointer', 'data-who': nick(who) }, icon('pointer'), h('span', {}, nick(who)))
        el.style.setProperty('--who', colorOf(who))
        pointers.append(el)
        marks.set(who, mark = { el, idle: undefined, at: '' })
      }
      const at = `translate(${Math.round(x)}px, ${Math.round(y)}px)`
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
  function tap(device: string): void {
    const mark = marks.get(device)
    if (!mark) return
    wake(mark)
    const ring = h('i', { class: 'tap' })
    mark.el.append(ring)
    setTimeout(() => ring.remove(), 600)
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
      setAddress(sandbox.page.url)
      look = null
      if (sandbox.page.id !== lastPage?.id) hides = []
      tellOpened(sandbox.page)
      paint()
    },
    onMoved: at => setAddress(at.url),
    onOpening: url => { root.classList.add('opening'); setAddress(url) },
    onAsk: addRequest,
    onAnswered: id => requests.querySelector(`[data-id="${CSS_escape(id)}"]`)?.remove(),
    onNotice: notice,
    onPersonal: sites => { personal = sites; paint() },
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
      if (same === false) notice(`${nick(device)} sees something else than you. “Bring everyone here” opens the page anew for all.`)
      else if (same && tellSame) notice(`${nick(device)} sees the page as you do.`)
      paint()
    },
    onPicking: box => {
      root.classList.toggle('picking', Boolean(box))
      aim.classList.toggle('hidden', !box)
      if (box) Object.assign(aim.style, { left: `${box.x}px`, top: `${box.y}px`, width: `${box.width}px`, height: `${box.height}px` })
    },
    onLook: next => { look = next; paintLook() },
    onMode: () => paint(),
    onPresence: () => paint(),
    onSpots: drawPointers,
    onTap: tap,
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
    for (const el of form.elements) (el as HTMLInputElement | HTMLButtonElement).disabled = !usable
    const host = live ? name(s!.host!) : ''
    const kept = s?.live ? ' · not recorded' : ' · recorded'
    if (!live) lastPage = null
    const alone = room.preparing && room.isHost
    status.textContent = !live ? '' : alone ? 'Only you see this. Answer cookie boxes, close pop-ups and sign in, then show it.'
      : room.preparing ? `${host} is getting the page ready` : room.solo ? 'Just you: the others go on without this' : room.isHost ? (room.host ? `You are sharing${kept}` : 'Your companion is not connected')
      : room.link === 'open' && room.isMember ? `${host} is sharing${room.mayAct() ? '' : ' · watching only'}${kept}`
      : room.link === 'none' ? `${host} is sharing${kept}`
      : room.link === 'connecting' ? `Connecting to ${host}…` : `No direct connection to ${host}`
    soloButton.hidden = !room.page || room.preparing
    prepareButton.hidden = !room.isHost || !room.host || !room.page || room.preparing || Boolean(room.solo)
    showButton.hidden = !alone || !room.page
    refuseButton.hidden = !alone || !room.host
    refuseButton.setAttribute('aria-pressed', String(room.refuses))
    if (!alone) requests.querySelector('[data-id="covered"]')?.remove()
    root.classList.toggle('alone', alone)
    soloButton.setAttribute('aria-pressed', String(Boolean(room.solo)))
    root.classList.toggle('solo', Boolean(room.solo))
    catchUpButton.hidden = !room.behind || Boolean(room.solo)
    peopleButton.hidden = !room.isMember
    const shared = live && Boolean(room.page) && !room.solo && !room.preparing
    const whom = room.following ?? leader()
    followButton.hidden = !shared || !whom
    followButton.setAttribute('aria-pressed', String(Boolean(room.following)))
    if (whom) followButton.lastElementChild!.textContent = room.following ? `Following ${nick(whom)}` : `Follow ${nick(whom)}`
    followButton.title = room.following ? 'Stop scrolling along. Scrolling by yourself does that too.' : 'Scroll along with them'
    const present = Object.keys(s?.seats ?? {}).filter(d => room.isHere(d))
    gatherButton.hidden = !shared || !room.mayAct() || !canWrite() || present.length < 2
    handButton.hidden = !shared || room.isHost || room.mayAct() || !canWrite() || room.link !== 'open'
    paintFaces(present)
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
    if (!people.classList.contains('hidden')) paintPeople()
    paintLook()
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
    cleanButton.classList.toggle('found', items.length > 0)
    // Only when something changed: a list that is open must not change under someone's hand.
    const now = JSON.stringify([items, hides])
    if (now === cleanShown) return
    cleanShown = now
    leftovers.replaceChildren(
      button('Point at something', 'Point at something on the page to take it off for everyone', () => {
        cleanButton.click()
        room.pick(true)
        root.classList.add('picking')
        room.page?.sandbox.element.focus({ preventScroll: true })
        notice('Click what should go. Escape cancels.')
      }, 'pointer'),
      ...(items.length ? [h('span', { class: 'small' }, look?.scrollLocked ? 'This lies over the page and keeps it from scrolling:' : 'This lies over the page:')] : []),
      ...items.map(item => h('div', { class: 'leftover' }, h('span', {}, item.text),
        button('Take off', `Take “${item.text}” off for everyone`, () => room.hide(item.selector, item.text)))),
      ...(hides.length ? [h('span', { class: 'small' }, 'Taken off:')] : []),
      ...hides.map(item => h('div', { class: 'leftover' }, h('span', {}, item.label || 'Something without words'),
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
    const code = h('input', { class: 'code', inputmode: 'numeric', placeholder: '0000 0000', maxlength: 9, 'aria-label': 'Pairing code', autocomplete: 'one-time-code' }) as HTMLInputElement
    const port = h('input', { class: 'port', inputmode: 'numeric', value: '4174', 'aria-label': 'Port' }) as HTMLInputElement
    // An app may tell people a command of its own, which names no site.
    const names = !reconnect && command.includes(EXAMPLE)
    const site = h('input', { class: 'site', type: 'text', inputmode: 'url', spellcheck: false, autocomplete: 'off', autocapitalize: 'off', placeholder: 'example.com', 'aria-label': 'Site to start with' }) as HTMLInputElement
    const signIn = h('select', { 'aria-label': 'Your account there' }, ...([['none', 'Signed out'], ['read-only', 'Signed in, only to look'], ['interactive', 'Signed in, and it may be used']] satisfies Array<[SignIn, string]>).map(([v, t]) => h('option', { value: v }, t))) as HTMLSelectElement
    const line = h('code', {}, command)
    const signInNote = h('p', { class: 'small' })
    const compose = (): void => {
      const mode = signIn.value as SignIn
      line.textContent = shareCommand(command, site.value, mode) ?? command
      signInNote.textContent = mode === 'none' ? '' : `A window opens for you to sign in. Everyone here then sees what your account sees${mode === 'read-only' ? '. Posting and changing things there is blocked.' : ', and what others submit asks you first.'}`
      if (mode !== 'none' && !shareCommand(command, site.value, mode)) signInNote.textContent = 'Name the site first.'
    }
    site.addEventListener('input', compose)
    signIn.addEventListener('change', compose)
    // Return here means "done with the address", not "share".
    site.addEventListener('keydown', ev => { if (ev.key === 'Enter') ev.preventDefault() })
    const go = h('button', { type: 'submit', class: 'primary' }, 'Start sharing') as HTMLButtonElement
    const watch = h('input', { type: 'checkbox' }) as HTMLInputElement
    const way = (value: string, checked: boolean, title: string, text: string): HTMLElement => h('label', { class: 'way' },
      h('input', { type: 'radio', name: 'record', value, checked, disabled: value === 'no' && !room.canGoLive }), h('span', {}, h('strong', {}, title), h('br'), text))
    const once = h('fieldset', { class: 'ways' },
      way('yes', true, 'Record it', room.canRecord ? 'The page and everything done on it are kept in this room’s history. Anyone who can read the room can play it back.' : 'Everything done on the page is kept in this room’s history. This app cannot keep the page itself, so it cannot be played back.'),
      way('no', false, 'Do not record', room.canGoLive ? 'Nothing goes into the history. It exists only between the people taking part, and ends when you stop.' : 'This room has no live connection between its members, which this needs.'))
    const recorded = (): boolean => (once.querySelector('input[value=yes]') as HTMLInputElement).checked
    const problem = h('p', { class: 'problem', role: 'alert' })
    const copy = (): void => {
      const failed = (): void => {
        getSelection()?.selectAllChildren(line)
        notice('Your browser does not let this page copy. The command is selected: copy it by hand.')
      }
      if (!navigator.clipboard) return failed()
      navigator.clipboard.writeText(line.textContent!).then(() => notice('Copied'), failed)
    }
    const el = h('form', { class: 'card' },
      h('h3', {}, reconnect ? 'Reconnect your browser' : 'Share a browser with everyone here'),
      h('p', {}, reconnect ? 'The program on your computer still has the page. Enter the same code to go on.' : 'Look for a place to stay, find it on the map, go through a feed: everyone gets the same live page, sees where the others point, and can click and type. It loads through your computer and goes straight to the others.'),
      h('ol', {},
        names ? h('li', {}, h('div', { class: 'where' }, h('label', {}, 'Start at ', site), h('label', {}, 'as ', signIn)), signInNote) : null,
        h('li', {}, reconnect ? 'If it is no longer running, start it again: ' : 'Run this in a terminal on your computer:', h('div', { class: 'command' }, line, button('Copy', 'Copy the command', copy))),
        h('li', {}, 'Enter the code it prints: ', code, h('details', {}, h('summary', {}, 'Port'), port))),
      once,
      h('label', { class: 'option' }, watch, ' Others may only watch and point until I let them click and type'),
      roomIsPublic() === false ? null : h('label', { class: 'warn' }, h('input', { type: 'checkbox', required: true }), roomIsPublic()
        ? ' This room is public. Anyone who joins sees the page I share, and what is recorded stays readable for everyone.'
        : ' This room may be public. If it is, anyone who joins sees the page I share, and what is recorded stays readable for everyone.'),
      h('p', { class: 'small' }, 'Only you see the page at first. Answer its cookie box, close what is in the way, sign in if you like, and then show it to everyone. They get it as you left it, with what you clicked and typed there. Pages you had open before it, and passwords, stay yours.'),
      go, problem, recordingsLink(),
      h('p', { class: 'small' }, 'What you type into password and card fields is never sent or recorded, and only you can fill them in. If you sign in, what the site then shows is part of the page. You need Node.js 22 or later, and Chrome, Edge or Firefox to share.'))
    el.addEventListener('submit', ev => {
      ev.preventDefault()
      go.disabled = true
      problem.textContent = ''
      room.startHosting({ url: `ws://127.0.0.1:${Number(port.value) || 4174}`, code: code.value, newcomers: watch.checked ? 'viewer' : 'controller', label, record: recorded() })
        .then(() => { offering = false; paint() }, (err: Error) => {
          problem.textContent = err.message
          go.disabled = false
        })
    })
    return el
  }

  const CSS_escape = (s: string): string => globalThis.CSS.escape(s)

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
    // Only when something changed: a list that is open must not close under someone's hand.
    const now = JSON.stringify([seats.map(([d, s]) => [d, name(d), s.role, room.isHere(d), room.matches.get(d)]), hosting, room.following, room.pointing, room.direct, personal, Boolean(room.page), Boolean(room.solo)])
    if (now === peopleShown) return
    peopleShown = now
    const rank = (d: string): number => (d === me ? 0 : d === room.summary?.host ? 1 : room.isHere(d) ? 2 : 3)
    const role = (device: string, seat: { role: SeatRole }): HTMLElement => hosting && device !== me
      ? h('select', { 'aria-label': `What ${nick(device)} may do`, onchange: (ev: Event) => void setRole(device, (ev.target as HTMLSelectElement).value as SeatRole) },
        ...([['controller', 'Can click and type'], ['viewer', 'Watch only']] satisfies Array<[SeatRole, string]>).map(([v, t]) => h('option', { value: v, selected: v === seat.role }, t)))
      : h('span', { class: 'small' }, device === room.summary?.host ? 'shares the page' : seat.role === 'viewer' ? 'watches' : 'can click and type')
    people.replaceChildren(
      ...seats.sort(([a], [b]) => rank(a) - rank(b)).map(([device, seat]) => h('div', { class: 'person' }, avatar(device),
        h('label', {}, h('span', { class: 'name' }, device === me ? `${nick(device)} (you)` : name(device)), ' ', role(device, seat)),
        hosting && room.matches.has(device) ? h('span', { class: 'small' }, room.matches.get(device) ? 'sees what you see' : 'sees something else') : null,
        device === me || !room.page || room.solo ? null : !room.isHere(device) ? h('span', { class: 'small' }, 'away')
          : button(room.following === device ? 'Following' : 'Follow', room.following === device ? `Stop following ${nick(device)}` : `Scroll along with ${nick(device)}`, () => room.follow(room.following === device ? null : device)))),
      ...(seats.length < 2 ? [h('span', { class: 'small' }, 'No one else is here yet.')] : []),
      h('label', { class: 'setting' }, h('input', { type: 'checkbox', checked: room.pointing, onchange: (ev: Event) => room.setPointing((ev.target as HTMLInputElement).checked) }), ' The others see where I point'),
      ...(hosting ? [h('label', { class: 'setting', title: 'Saves your upload. The site then sees their internet addresses, and which app they use. What needs your cookies still goes through you.' },
        h('input', { type: 'checkbox', checked: room.direct, onchange: (ev: Event) => room.setDirect((ev.target as HTMLInputElement).checked) }),
        ' Others load public parts of the page straight from the site')] : []),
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
      for (const { idle } of marks.values()) clearTimeout(idle)
      replay?.close()
      room.close()
      root.remove()
    },
  }
}
