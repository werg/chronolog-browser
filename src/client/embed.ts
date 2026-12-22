// SPDX-License-Identifier: MIT
// `chronolog-browser/viewer`: a shared browser as a view inside another app's room (a call, a
// Desktop window), over that room's own session and direct links.
//
//   const view = mountSharedBrowser(element, { session, links: attachment.rtc })
//   view.destroy()
import { h } from './dom.js'
import type { PeerLinks } from './peers.js'
import { Room, type PersonalSite, type RoomSession } from './room.js'
import { replayView } from './replay-view.js'
import type { Approval, ApprovalDecision, SeatRole } from '../types.js'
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
  /** How people get the companion program. */
  command?: string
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
  command = 'npx chronolog-browser share https://example.com',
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

  // ---- Layout ----
  const button = (text: string, title: string, run: () => void): HTMLButtonElement =>
    h('button', { type: 'button', title, 'aria-label': title, onclick: run }, text) as HTMLButtonElement
  const address = h('input', { class: 'address', type: 'text', spellcheck: false, autocomplete: 'off', 'aria-label': 'Address' }) as HTMLInputElement
  const form = h('form', { class: 'bar' },
    button('←', 'Back', () => room.travel(-1)), button('→', 'Forward', () => room.travel(1)), button('↻', 'Reload', () => room.reload()),
    address, h('button', { type: 'submit' }, 'Go')) as HTMLFormElement
  const status = h('span', { class: 'status', role: 'status' })
  const soloButton = button('Just me', 'Use the page by yourself for a while. The others see nothing of it, and nothing is submitted.', () => room.setSolo(!room.solo))
  const catchUpButton = button('Catch up', 'Someone did something your page does not have. Open it again as it is for the others.', () => room.catchUpNow())
  let personal: PersonalSite[] = []
  const leftovers = h('div', { class: 'leftovers hidden', role: 'region', 'aria-label': 'Leftover overlays' })
  let look: { leftovers: Array<{ selector: string; text: string }>; scrollLocked: boolean; contentHidden: boolean } | null = null
  const people = h('div', { class: 'people hidden' })
  const peopleButton = button('People', 'Who may control the page', () => { people.classList.toggle('hidden'); paintPeople() })
  const takeOverButton = button('Share mine instead', 'Share a browser from this computer instead', () => { offering = true; paint() })
  const recordingsButton = button('Recordings', 'Recordings of pages that were shared here', () => void showRecordings())
  const stopButton = button('Stop sharing', 'Stop sharing', () => void room.stopSharing().then(paint))
  const requests = h('div', { class: 'requests' })
  const notices = h('div', { class: 'notices', 'aria-live': 'polite' })
  const card = h('div', { class: 'start' })
  const stage = h('div', { class: 'stage' }, requests, notices, card)
  const root = h('div', { class: 'cb-shared' }, h('style', {}, CSS), h('div', { class: 'top' }, form, status, catchUpButton, soloButton, peopleButton, recordingsButton, takeOverButton, stopButton), leftovers, people, stage)
  container.append(root)

  form.addEventListener('submit', ev => {
    ev.preventDefault()
    const url = address.value.trim()
    if (!url) return
    room.open(/^[a-z][a-z0-9+.-]*:/i.test(url) ? url : `https://${url}`)
    address.blur()
  })

  function notice(message: string): void {
    if ([...notices.children].some(n => n.textContent === message)) return
    const el = h('div', { class: 'notice' }, message)
    notices.append(el)
    while (notices.children.length > 4) notices.firstChild!.remove()
    setTimeout(() => el.remove(), 7000)
  }

  const setAddress = (url: string): void => {
    shownUrl = url
    if (address.ownerDocument.activeElement !== address && (address.getRootNode() as ShadowRoot).activeElement !== address) address.value = url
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
      paint()
    },
    onMoved: at => setAddress(at.url),
    onOpening: url => { root.classList.add('opening'); setAddress(url) },
    onAsk: addRequest,
    onAnswered: id => requests.querySelector(`[data-id="${CSS_escape(id)}"]`)?.remove(),
    onNotice: notice,
    onPersonal: sites => { personal = sites; paint() },
    onLook: next => { look = next; paintLook() },
    onMode: () => paint(),
    onHostEnded: reason => {
      requests.replaceChildren()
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
    const usable = (Boolean(room.solo) || (room.mayAct() && canWrite())) && Boolean(room.page)
    for (const el of form.elements) (el as HTMLInputElement | HTMLButtonElement).disabled = !usable
    const host = live ? name(s!.host!) : ''
    const kept = s?.live ? ' · not recorded' : ' · recorded'
    status.textContent = !live ? '' : room.solo ? 'Just you: the others go on without this' : room.isHost ? (room.host ? `You are sharing${kept}` : 'Your companion is not connected')
      : room.link === 'open' && room.isMember ? `${host} is sharing${room.mayAct() ? '' : ' · watching only'}${kept}`
      : room.link === 'none' ? `${host} is sharing${kept}`
      : room.link === 'connecting' ? `Connecting to ${host}…` : `No direct connection to ${host}`
    soloButton.hidden = !room.page
    soloButton.setAttribute('aria-pressed', String(Boolean(room.solo)))
    root.classList.toggle('solo', Boolean(room.solo))
    catchUpButton.hidden = !room.behind || Boolean(room.solo)
    peopleButton.hidden = !(room.isHost && room.host)
    recordingsButton.hidden = !recorded
    stopButton.hidden = !room.isHost
    takeOverButton.hidden = !(live && !room.isHost && room.isMember && room.link === 'failed' && canWrite() && !offering)
    const shows = !ready ? '' : !live || offering ? 'invite' : room.isHost && !room.host ? 'reconnect' : !room.isMember ? 'join' : !room.page ? 'wait' : ''
    const key = shows === 'wait' ? `wait ${room.link}` : shows === 'join' ? `join ${s?.live}` : shows
    if (card.dataset.shows !== key) {
      card.dataset.shows = key
      card.replaceChildren(...(shows === 'wait' ? [waitCard(host)] : shows === 'join' ? [joinCard(host)] : shows ? [shareCard(shows === 'reconnect')] : []))
      card.classList.toggle('hidden', !shows)
    }
    if (!people.classList.contains('hidden')) paintPeople()
    paintLook()
  }

  function paintLook(): void {
    const host = Boolean(room.isHost && room.host && room.page)
    const items = look?.leftovers ?? []
    const trouble = Boolean(look && (look.scrollLocked || look.contentHidden))
    leftovers.classList.toggle('hidden', !host || (!items.length && !trouble))
    if (!host) return leftovers.replaceChildren()
    leftovers.replaceChildren(
      ...(trouble ? [h('p', { class: 'small' }, look!.contentHidden ? 'The story is hidden on this copy.' : 'Scrolling is locked on this copy.')] : []),
      ...items.map(item => h('div', { class: 'leftover' },
        h('span', {}, item.text || item.selector),
        button('Hide', `Hide ${item.selector} for everyone`, () => room.hide(item.selector)))),
    )
  }

  const waitCard = (host: string): HTMLElement => room.link === 'failed'
    ? h('div', { class: 'card' }, h('h3', {}, `No direct connection to ${host}`), h('p', {}, links
      ? 'The page comes straight from their computer, and it cannot be reached from here right now. Trying again.'
      : 'This room has no direct links between its members, and a shared page needs one.'))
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
    const go = h('button', { type: 'submit', class: 'primary' }, 'Start sharing') as HTMLButtonElement
    const watch = h('input', { type: 'checkbox' }) as HTMLInputElement
    const way = (value: string, checked: boolean, title: string, text: string): HTMLElement => h('label', { class: 'way' },
      h('input', { type: 'radio', name: 'record', value, checked, disabled: value === 'no' && !room.canGoLive }), h('span', {}, h('strong', {}, title), h('br'), text))
    const once = h('fieldset', { class: 'ways' },
      way('yes', true, 'Record it', room.canRecord ? 'The page and everything done on it are kept in this room’s history. Anyone who can read the room can play it back.' : 'Everything done on the page is kept in this room’s history. This app cannot keep the page itself, so it cannot be played back.'),
      way('no', false, 'Do not record', room.canGoLive ? 'Nothing goes into the history. It exists only between the people taking part, and ends when you stop.' : 'This room has no live connection between its members, which this needs.'))
    const recorded = (): boolean => (once.querySelector('input[value=yes]') as HTMLInputElement).checked
    const problem = h('p', { class: 'problem', role: 'alert' })
    const el = h('form', { class: 'card' },
      h('h3', {}, reconnect ? 'Reconnect your browser' : 'Share a browser with everyone here'),
      h('p', {}, 'Everyone gets the same live page and can click and type in it. It loads through your computer and goes straight to the others.'),
      h('ol', {},
        h('li', {}, 'On your computer, run ', h('code', {}, command), ' ', button('Copy', 'Copy the command', () => void navigator.clipboard?.writeText(command).then(() => notice('Copied')))),
        h('li', {}, 'Enter the code it prints: ', code, h('details', {}, h('summary', {}, 'Port'), port))),
      once,
      h('label', { class: 'option' }, watch, ' Others may only watch until I let them'),
      roomIsPublic() === false ? null : h('label', { class: 'warn' }, h('input', { type: 'checkbox', required: true }), roomIsPublic()
        ? ' This room is public. Anyone who joins sees the page I share, and what is recorded stays readable for everyone.'
        : ' This room may be public. If it is, anyone who joins sees the page I share, and what is recorded stays readable for everyone.'),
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
    requests.append(h('div', { class: 'request', role: 'alertdialog', 'data-id': a.id },
      h('strong', {}, `${name(a.author)} wants to submit something`),
      h('p', {}, `${a.method} ${a.url}`),
      h('div', {}, button('Allow once', 'Allow once', decide('once')), button('Allow here', `Allow everything on ${a.origin}`, decide('origin')), button('Deny', 'Deny', decide('deny')))))
  }

  function paintPeople(): void {
    const seats = Object.entries(room.summary?.seats ?? {}).filter(([device]) => device !== me)
    people.replaceChildren(...(seats.length ? seats.map(([device, seat]) => h('label', {}, name(device), ' ',
      h('select', { onchange: (ev: Event) => void room.write('seat', { member: device, role: (ev.target as HTMLSelectElement).value }) },
        ...([['controller', 'Can click and type'], ['viewer', 'Watch only']] satisfies Array<[SeatRole, string]>).map(([v, t]) => h('option', { value: v, selected: v === seat.role }, t)))))
      : ['No one else is here yet.']),
      ...personal.map(({ site, open }) => h('label', { title: 'Their pages then load fully. Someone who tampers with their own could read anything your account shows there.' },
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
      replay?.close()
      room.close()
      root.remove()
    },
  }
}
