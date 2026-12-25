// SPDX-License-Identifier: MIT
// A site with one of everything a shared page has to get right.
import { createHash } from 'node:crypto'
import http from 'node:http'
import { WebSocketServer } from 'ws'

export interface TestSite { url: string; counts: Record<string, number>; /** Files of `/media`, each with the origin that asked. */ asked: string[]; close(): void }

const page = (title: string, body: string): string => `<!doctype html><html><head><title>${title}</title><link rel="stylesheet" href="/style.css"></head><body>${body}</body></html>`

/** A font with only a very wide A in it. */
const WIDE_FONT = Buffer.from('AAEAAAAKAIAAAwAgT1MvMkUgSa0AAAEoAAAAYGNtYXAADACUAAABkAAAADRnbHlmTRZ3QAAAAcwAAAAwaGVhZDkNEnAAAACsAAAANmhoZWEOdgtXAAAA5AAAACRobXR4DhAAAAAAAYgAAAAIbG9jYQAYAAwAAAHEAAAABm1heHAABAAGAAABCAAAACBuYW1lp1ZauAAAAfwAAABmcG9zdAADAAAAAAJkAAAAIAABAAAAAQAAhwIobV8PPPUAAwPoAAAAAOdRZ2oAAAAA51FnagAAAAALVAK8AAAAAwACAAAAAAAAAAEAAAMg/zgAAAu4AAAAZAtUAAEAAAAAAAAAAAAAAAAAAAACAAEAAAACAAQAAQAAAAAAAgAAAAAAAAAAAAAAAAAAAAAAAwcIAZAABQAEAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAPz8/PwAAAEEAQQMgAAAAAAMgAMgAAAAAAAAAAAAAAAAAAAAgAAACWAAAC7gAAAAAAAIAAAADAAAAFAADAAEAAAAUAAQAIAAAAAQABAABAAAAQf//AAAAQf///8AAAQAAAAAAAAAMABgAAAABAAAAAAH0ArwAAwAAMREhEQH0Arz9RAABAAAAAAtUArwAAwAAMREhEQtUArz9RAAAAAQANgABAAAAAAABAAkAAAABAAAAAAACAAcACQADAAEECQABABIAEAADAAEECQACAA4AIlRlc3QgV2lkZVJlZ3VsYXIAVABlAHMAdAAgAFcAaQBkAGUAUgBlAGcAdQBsAGEAcgAAAAMAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=', 'base64')

const HOME = page('Home', `
<script src="/analytics.js"></script>
<script nomodule src="/old.js"></script>
<script>window.dataLayer=window.dataLayer||[];function gtag(){dataLayer.push(arguments);}gtag('config','G-TEST');</script>
<img src="https://www.facebook.com/tr?id=1" width="1" height="1" alt="">
<div id="global-cookie-message" class="govuk-cookie-banner">Cookies on this site</div>
<div data-component="ad-slot">Advert</div>
<div id="paywall" class="tp-modal">Subscribe to keep reading</div>
<div class="g-recaptcha" data-sitekey="test"></div>
<div class="StripeElement" id="card-element">Card</div>
<div id="dux-privacy">Cookie choices</div>
<div id="credential_picker_container">Sign in with Google</div>
<script src="https://js.stripe.com/v3/"></script>
<script src="https://accounts.google.com/gsi/client"></script>
<script src="https://cdn.launchdarkly.com/sdk.js"></script>
<script src="https://cdn.tinypass.com/api/tinypass.min.js"></script>
<script src="https://cdn.optimizely.com/js/1.js"></script>
<h1>Home</h1><p id="who"></p><p id="random"></p><p id="clock"></p><p id="feed"></p><p id="ticks"></p><p id="socket"></p><p id="worker"></p><p id="store"></p>
<img id="pic" src="/pic.svg" width="40" height="40"><img id="none" src="/missing.png" onerror="this.alt='gone'" width="10" height="10">
<button id="count">0</button> <button id="save">Save</button> <span id="saved"></span> <button id="more">More</button> <span id="more-out"></span>
<input id="name" aria-label="Name"> <p id="echo"></p> <textarea id="note"></textarea> <div id="rich" contenteditable="true"></div>
<label><input type="checkbox" id="box"> Box</label> <select id="pick"><option>a</option><option>b</option></select>
<input id="pw" type="password"> <input id="card" autocomplete="cc-number">
<canvas id="board" width="400" height="200" style="background:#eee;touch-action:none"></canvas>
<a id="next" href="/next?x=1">Next</a> <a id="push" href="/pushed">Push</a> <a id="pop" href="//popup.invalid/" target="_blank">Pop</a>
<form action="/sent" method="post"><input name="q" id="q"><button id="send">Send</button></form>
<iframe id="inner" src="/inner" width="300" height="60"></iframe>
<input id="todo" aria-label="New thing"> <ul id="todos"></ul>
<my-box></my-box> <span id="swap"><input class="find"></span>
<script>
  const $ = id => document.getElementById(id), show = (id, v) => { $(id).textContent = v }
  show('who', location.href + ' ' + document.cookie + ' ' + (window.top === window))
  show('random', Math.random() + ' ' + crypto.randomUUID()); show('clock', new Date().getFullYear())
  const visits = Number(localStorage.getItem('visits') || '0') + 1
  localStorage.setItem('visits', String(visits)); localStorage.setItem('k', 'v'); show('store', localStorage.getItem('k') + localStorage.length + '/' + visits)
  $('count').onclick = e => { e.target.textContent = +e.target.textContent + 1 }
  $('save').onclick = async () => { const r = await fetch('/api/save', { method: 'POST', body: Math.random() + '' }); show('saved', r.ok ? 'saved ' + await r.text() : 'refused') }
  $('more').onclick = async () => { const { say } = await import('./lazy.js'); show('more-out', say()) }
  $('todo').onkeydown = e => { if (e.key !== 'Enter' || !e.target.value.trim()) return; $('todos').append(Object.assign(document.createElement('li'), { textContent: e.target.value.trim() })); e.target.value = '' }
  $('name').oninput = e => show('echo', e.target.value.toUpperCase())
  $('push').onclick = e => { e.preventDefault(); history.pushState({ n: 1 }, '', '/pushed'); show('feed', location.pathname) }
  onpopstate = () => show('feed', location.pathname)
  $('swap').oninput = e => { if ($('swap').dataset.done) return; $('swap').dataset.done = 1; const old = e.target; setTimeout(() => { const two = old.cloneNode(); $('swap').replaceChildren(two); two.focus(); setTimeout(() => { two.value = old.value }, 60) }, 30) }
  addEventListener('keydown', e => { if (e.key === 'j' && e.target === document.body) show('feed', 'j pressed') })
  const x = new XMLHttpRequest; x.open('GET', '/api/feed'); x.onload = () => show('feed', x.responseText); x.send()
  const es = new EventSource('/api/ticks'); es.onmessage = e => show('ticks', e.data)
  const ws = new WebSocket('ws://' + location.host + '/live'); ws.onmessage = e => { $('socket').textContent += e.data + ';' }; ws.onopen = () => ws.send('hi')
  const w = new Worker('/worker.js'); w.onmessage = e => show('worker', e.data); w.postMessage(20)
  const c = $('board'), g = c.getContext('2d'); let on = false; c.dataset.n = 0
  c.onpointerdown = e => { on = true; c.setPointerCapture(e.pointerId); g.beginPath(); g.moveTo(e.offsetX, e.offsetY) }
  c.onpointermove = e => { if (on) { g.lineTo(e.offsetX, e.offsetY); g.stroke(); c.dataset.n++ } }
  c.onpointerup = () => { on = false; c.dataset.done = 1 }
  customElements.define('my-box', class extends HTMLElement { connectedCallback() { this.attachShadow({ mode: 'open' }).innerHTML = '<button>in shadow</button>'; this.shadowRoot.firstChild.onclick = e => { e.target.textContent = 'clicked' } } })
</script>`)

export async function startSite(): Promise<TestSite> {
  const counts: Record<string, number> = {}
  const asked: string[] = []
  let results = 0
  const server = http.createServer((req, res) => {
    void (async () => {
      const path = (req.url ?? '/').split('?')[0]
      const key = `${req.method} ${path}`
      counts[key] = (counts[key] ?? 0) + 1
      const send = (type: string, body: string | Buffer, headers: http.OutgoingHttpHeaders = {}): unknown => res.writeHead(200, { 'content-type': type, ...headers }).end(body)
      if (path === '/') return send('text/html', HOME, { 'set-cookie': ['sid=http-only-secret; HttpOnly', 'theme=dark'], 'x-frame-options': 'DENY', 'content-security-policy': "default-src 'self'; frame-ancestors 'none'" })
      if (path === '/analytics.js') return send('text/javascript', 'window.__tracked = 1')
      if (path === '/old.js') return send('text/javascript', 'window.__old = 1')
      if (path === '/style.css') return send('text/css', '@import "/more.css"; h1 { color: rgb(1, 2, 3) }')
      if (path === '/more.css') return send('text/css', '#next { background: url(pic.svg) }')
      if (path === '/pic.svg') return send('image/svg+xml', '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect width="10" height="10" fill="red"/></svg>')
      if (path === '/lazy.js') return send('text/javascript', "import { word } from './word.js'; export const say = () => word + ' ' + new URL(import.meta.url).pathname")
      if (path === '/away') return void res.writeHead(429, { 'content-type': 'text/html' }).end('<title>Bot or Not?</title><script>0</script><p>Show us your human side')
      if (path === '/word.js') return send('text/javascript', "export const word = 'lazy'")
      if (path === '/worker.js') return send('text/javascript', 'onmessage = e => postMessage(e.data * 2 + 2 + location.pathname)')
      if (path === '/dyn') return send('text/html', page('Dyn', `<span id="self"></span><span id="added"></span><script src="/dyn-self.js" project="p1"></script>
<script>{ const added = document.createElement('script'); added.type = 'module'; added.integrity = 'sha384-Lc+qXGpKP0r75Vowm8racOIUm419zZW7rnyDtTgoKprYLWkQE3j21wSYC1lZxmd8'; added.src = '/dyn-added.js'; document.head.append(added) }</script>
<p id="eval"></p><p id="made"></p><p id="written"></p><p id="worker"></p><p id="blob"></p><p id="blobsrc"></p><p id="tick"></p>
<script>
  const show = (id, v) => { document.getElementById(id).textContent = v }
  show('eval', [eval('location.pathname'), window.eval('location.pathname'), (0, eval)('location.pathname'), new window.Function('return location.pathname')()].join(' '))
  const made = document.createElement('script')
  made.textContent = 'window.__made = location.pathname'
  document.body.appendChild(made)
  show('made', window.__made)
  document.write('<script src="/dyn-written.js"><\\/script>')
  const worker = new Worker('/dyn-worker.js')
  worker.onmessage = e => show('worker', e.data)
  worker.postMessage(1)
  const blob = new Worker(URL.createObjectURL(new Blob(['postMessage(location.pathname)'], { type: 'text/javascript' })))
  blob.onmessage = e => show('blob', e.data)
  const blobSrc = document.createElement('script')
  blobSrc.src = URL.createObjectURL(new Blob(['document.getElementById("blobsrc").textContent = location.pathname'], { type: 'text/javascript' }))
  document.body.appendChild(blobSrc)
  setInterval('window.__ticks = (window.__ticks || 0) + 1; if (window.__ticks === 2) document.getElementById("tick").textContent = "tick 2"', 20)
</script>`))
      if (path === '/dyn-written.js') return send('text/javascript', 'document.getElementById("written").textContent = location.pathname')
      if (path === '/dyn-worker.js') return send('text/javascript', 'importScripts("/dyn-lib.js"); onmessage = () => postMessage(self.lib + location.pathname)')
      if (path === '/dyn-added.js') return send('text/javascript', "import { word } from './word.js'; document.getElementById('added').textContent = word")
      if (path === '/dyn-self.js') return send('text/javascript', `document.getElementById('self').textContent = [document.querySelector('script[src*="/dyn-self"]').getAttribute('project'), document.querySelectorAll('script[src="/dyn-self.js"]').length].join()`)
      if (path === '/dyn-lib.js') return send('text/javascript', 'self.lib = "lib"')
      if (path === '/api/feed') return send('text/plain', `feed ${counts[key]} ${Math.random()}`)
      if (path === '/api/save') return send('text/plain', String(counts[key]))
      if (path === '/api/ticks') {
        res.writeHead(200, { 'content-type': 'text/event-stream' }).write('data: tick 1\n\n')
        return setTimeout(() => res.write('data: tick 2\n\n'), 150)
      }
      if (path === '/next') return send('text/html', page('Next', `<h1>Next page</h1><p>${req.url}</p><a id="home" href="/">Home</a>`))
      // What people look at together: a long feed, a list that scrolls by itself, and a map that zooms with the wheel
      if (path === '/feed') return send('text/html', page('Feed', `<h1>Feed</h1>
<div id="list" style="height:200px;overflow:auto">${Array.from({ length: 40 }, (_, i) => `<p id="row${i}" style="height:40px">Row ${i}</p>`).join('')}</div>
${Array.from({ length: 30 }, (_, i) => `<article id="post${i}" style="height:${200 + (i % 3) * 120}px;border:1px solid">Post ${i} <button>Like</button></article>`).join('')}`))
      if (path === '/graph') {
        let body = ''
        for await (const c of req) body += String(c)
        const { operationName } = JSON.parse(body) as { operationName: string }
        return send('text/plain', String(counts[operationName] = (counts[operationName] ?? 0) + 1))
      }
      if (path === '/moody') return send('text/html', page('Moody', Array.from({ length: 12 }, (_, i) => `<p>Room ${i}</p>`).join('')))
      // Pinned columns belong to the page
      if (path === '/pinned') return send('text/html', page('Pinned', `<div style="width:560px">${'<p>A post that is worth reading</p>'.repeat(30)}</div><div style="position:fixed;top:0;bottom:0;left:600px;width:300px;background:#eee">Trending <button id="more">More</button></div>`))
      // Cookie boxes: one that comes late and can be refused, on the first page and the next, and one that only takes a yes
      if (path === '/jar' || path === '/jar2' || path === '/yes') return send('text/html', page('Jar', `<h1>Rooms</h1><i id="at">${path}</i><button>Reject all</button><p id="saved"></p><a id="next" href="/jar2">Next</a><input id="note">
<script>const saved = document.getElementById('saved'); let refused = 0
setTimeout(() => { const d = document.createElement('div'); d.id = 'jar'; d.style = 'position:fixed;left:0;right:0;bottom:0;height:120px;background:#fff'
d.innerHTML = 'We and our 900 partners use cookies. <button aria-expanded="false">Necessary cookies</button> <button id="all">Accept all</button>' + (location.pathname === '/yes' ? '' : ' <button id="few">Only necessary</button>')
document.body.append(d); document.getElementById('all').onclick = () => { d.remove(); saved.textContent = 'everything' }
const few = document.getElementById('few'); if (few) few.onclick = async () => { d.remove(); saved.textContent = 'necessary ' + ++refused + ' ' + await (await fetch('/save-choice', { method: 'POST', body: 'few' })).text() } }, 600)</script>`))
      if (path === '/save-choice') return send('text/plain', 'kept')
      // A pop-up that takes its time, longer than a copy waits for what is not there
      if (path === '/dawdle') return send('text/html', page('Dawdle', `<h1>Rooms</h1><p id="closed">0</p><script>setTimeout(() => { const d = document.createElement('div'); d.id = 'late-offer'; d.style = 'position:fixed;inset:80px;background:#fff'
d.innerHTML = 'Sign in, save money <button id="dismiss">Close</button>'; document.body.append(d); d.lastChild.onclick = () => { d.remove(); document.getElementById('closed').textContent++ } }, 11000)</script>`))
      // A pop-up that shows before its button works, as pages do that come ready-made from the server
      if (path === '/early') return send('text/html', page('Early', `<h1>Rooms</h1><p id="closed">0</p><div id="early-offer" style="position:fixed;inset:80px;background:#fff">Sign in, save money <button id="dismiss">Close</button></div>
<script>setTimeout(() => { document.getElementById('dismiss').onclick = e => { e.target.parentElement.remove(); document.getElementById('closed').textContent++ } }, 3500)</script>`))
      // A map that loses a turn of the wheel where the window is small, and writes into the address how far in it is
      if (path === '/steps') return send('text/html', page('Steps', `<div id="steps-map" style="width:100%;height:400px"><canvas style="width:100%;height:400px"></canvas></div><p id="zoom">13</p>
<script>let z = 13, turns = 0
document.querySelector('canvas').addEventListener('wheel', e => { e.preventDefault(); if (++turns === 2 && innerWidth < 1400) return; z -= Math.sign(e.deltaY); document.getElementById('zoom').textContent = z
  setTimeout(() => history.replaceState(null, '', '/steps/@38.7213,-9.1393,' + z + 'z'), 200) }, { passive: false })</script>`))
      // A map as wide as the window, that moves its drawing about while it zooms
      if (path === '/atlas') return send('text/html', page('Atlas', `<div id="atlas-map" style="position:relative;width:100%;height:400px;overflow:hidden"><canvas style="position:absolute;left:-60px;top:-40px;width:calc(100% + 120px);height:480px"></canvas></div><p id="spots"></p>
<script>const map = document.getElementById('atlas-map'), canvas = map.firstChild, spots = []
canvas.addEventListener('wheel', e => { e.preventDefault(); const r = map.getBoundingClientRect(); spots.push(Math.round(e.clientX - r.left - r.width / 2) + ',' + Math.round(e.clientY - r.top - r.height / 2))
  document.getElementById('spots').textContent = spots.join(' '); canvas.style.left = -10 - Math.random() * 90 + 'px'; canvas.style.top = -5 - Math.random() * 60 + 'px' }, { passive: false })</script>`))
      // A cookie box whose answer is remembered, and a pop-up that comes back every time
      if (path === '/welcome') return send('text/html', page('Welcome', `<h1>Rooms</h1><div id="cookies" hidden>We use cookies <button id="necessary">Only necessary</button></div>
<div id="genius-modal" style="position:fixed;inset:80px;background:#fff">Sign in, save money <button id="close">Close</button></div><div id="promo-banner" style="position:fixed;bottom:0;width:100%;height:60px">Get our app</div><p id="seen"></p><p id="rates"></p><a id="on" href="/next?x=1">On</a><input id="search" aria-label="Search"><input id="pass" type="password">
<script>const box = document.getElementById('cookies'), seen = document.getElementById('seen')
box.hidden = document.cookie.includes('consent=1'); document.getElementById('necessary').onclick = () => { document.cookie = 'consent=1; path=/'; localStorage.lang = 'pt'; box.hidden = true }
document.getElementById('close').onclick = e => e.target.parentElement.remove()
seen.textContent = 'lang ' + localStorage.lang
// Late, by itself, and two different things at one address
const ask = name => fetch('/graph', { method: 'POST', body: JSON.stringify({ operationName: name, at: Math.random() }) }).then(r => r.text())
setTimeout(async () => { const tax = ask('tax'); document.getElementById('rates').textContent = 'rate ' + await ask('rate') + ', tax ' + await tax }, 2500)</script>`))
      if (path === '/wide.ttf') return send('font/ttf', WIDE_FONT)
      // From another address, and called something else, as Google's icon font is
      if (path === '/far.ttf') return send('text/html', WIDE_FONT, { 'x-content-type-options': 'nosniff', 'access-control-allow-origin': '*' })
      if (path === '/look') return send('text/html', page('Look', `<style>@font-face{font-family:"Test Wide";src:url(/wide.ttf) format("truetype")} @font-face{font-family:"Far Wide";src:url(//localhost:${req.headers.host!.split(':')[1]}/far.ttf) format("truetype")} span{font:20px monospace} .logo{content:var(--logo)}</style>
<span id="far" style="font-family:'Far Wide',monospace">AAAA</span><div id="rows"></div>
<span id="styled" style="font-family:'Test Wide',monospace">AAAA</span><br><span id="scripted" style="font-family:'Script Wide',monospace">AAAA</span><p id="consent"></p>
<script>document.fonts.add(new FontFace('Script Wide', 'url(/wide.ttf)'))
document.getElementById('consent').textContent = 'cookieStore' in window ? 'cookieStore' : 'document.cookie'
const box = document.createElement('div'); box.innerHTML = '<img id="late" src="//' + location.host + '/pic.svg" width="40" height="40">'
setTimeout(() => document.body.append(box), 800)
const rows = () => { document.getElementById('rows').innerHTML = '<div class="logo" style="--logo: url(' + location.origin + '/pic.svg)"></div>' }
rows(); const redraw = setInterval(() => { if (getComputedStyle(document.querySelector('.logo')).content.includes('blob:')) { clearInterval(redraw); rows(); document.getElementById('rows').className = 'again' } }, 300)</script>`))
      // Sends the size of its window along, gets other results each time, and says how it wants to be answered
      if (path === '/window') return send('text/html', page('Window', `<p id="results"></p><p id="again"></p><p id="anonymous"></p><p id="opaque"></p>
<script>const show = (id, url, options) => fetch(url, options).then(async r => { document.getElementById(id).textContent = r.type === 'opaque' ? 'opaque' : await r.text() })
const search = id => show(id, '/results?q=cafes&w=' + innerWidth + '&h=' + innerHeight + '&list=' + (innerHeight - 20) + '&span=' + innerHeight * 26.637 + '&at=' + Date.now())
document.cookie = 'who=ada'; search('results'); document.getElementById('again').onclick = () => search('again'); document.getElementById('again').textContent = 'Again'
show('anonymous', '/who', { credentials: 'omit' }); show('opaque', '//localhost:' + location.port + '/who', { mode: 'no-cors' })</script>`))
      // Public files at another address, one of them different each time, and one that is not for everyone
      if (path === '/media') return send('text/html', page('Media', `<p id="film"></p><button id="again">Again</button>
<script>const far = '//localhost:' + location.port
document.body.insertAdjacentHTML('beforeend', '<img id="open" src="' + far + '/open.svg"><img id="fickle" src="' + far + '/fickle.svg"><img id="own" src="/own.svg">')
document.head.append(Object.assign(document.createElement('script'), { src: far + '/far.js' }))
let n = 0; const film = async () => { const b = await (await fetch(far + '/film.bin')).arrayBuffer(); document.getElementById('film').textContent = 'film ' + b.byteLength + ' ' + ++n }
film(); document.getElementById('again').onclick = film</script>`))
      if (['/open.svg', '/fickle.svg', '/own.svg'].includes(path)) {
        asked.push(`${path} ${req.headers.origin ?? 'tag'}`)
        // As large packed as unpacked, like a real picture
        const filling = Array.from({ length: 600 }, (_, i) => createHash('sha256').update(`${path} ${i} ${path === '/fickle.svg' ? Math.random() : ''}`).digest('base64')).join('')
        return send('image/svg+xml', `<svg xmlns="http://www.w3.org/2000/svg" width="40" height="40"><!--${filling}--><rect width="40" height="40" fill="red"/></svg>`, path === '/own.svg' ? {} : { 'access-control-allow-origin': '*' })
      }
      if (path === '/led') return void res.writeHead(302, { location: '/led-there' }).end()
      if (path === '/far.js') {
        asked.push(`${path} ${req.headers.origin ?? 'tag'}`)
        return send('text/javascript', `document.body.dataset.at = window.location.pathname;${Array.from({ length: 3_000 }, (_, i) => `function part${i}() { return ${Math.sin(i)} }`).join('\n')}`, { 'access-control-allow-origin': '*' })
      }
      if (path === '/film.bin') {
        asked.push(`${path} ${req.headers.origin ?? 'tag'}`)
        return send('video/mp4', Buffer.alloc(300_000, 7), { 'access-control-allow-origin': '*' })
      }
      if (path === '/results') return send('text/plain', `result ${++results}`)
      if (path === '/who') return send('text/plain', req.headers.cookie?.includes('who=') ? 'known' : 'nobody', { 'cache-control': 'no-store' })
      // As large sites are: a lot of elements at once, a script that takes the global name away, and a map that is put together differently each time
      if (path === '/large') return send('text/html', page('Large', `<div id="many"></div><div id="layers"><div style="width:800px;height:400px"><canvas width="800" height="400"></canvas></div></div><p id="zoom">0</p><p id="where"></p>
<script>window.globalThis = null
const row = i => '<div class="card c' + i + '"><div class="inner"><span>Card ' + i + '</span> <b>text</b> <i>more</i></div></div>'
document.getElementById('many').innerHTML = '<div style="height:20px;overflow:hidden">' + Array.from({ length: 5000 }, (_, i) => row(i)).join('') + '</div>'
for (let i = 0; i < 3000; i++) { const el = document.createElement('p'); el.hidden = true; el.textContent = i; document.getElementById('many').append(el) }
document.getElementById('where').textContent = window.location.pathname
window.globalThis = window
let z = 0; document.querySelector('canvas').parentElement.addEventListener('wheel', e => { e.preventDefault(); z += e.deltaY; document.getElementById('zoom').textContent = String(z) }, { passive: false })</script>`))
      // A chunk the site asks for and does not have. The copy has to stay usable.
      if (path === '/gap') return send('text/html', page('Gap', `<h1>Listings</h1><p id="miss">waiting</p><button id="alive">0</button>
<script>
  const s = document.createElement('script')
  s.src = '/no-such-chunk.js'
  s.onerror = () => { document.getElementById('miss').textContent = 'missed' }
  document.head.append(s)
  document.getElementById('alive').onclick = e => { e.target.textContent = String(+e.target.textContent + 1) }
</script>`))
      if (path === '/map') return send('text/html', page('Map', `<canvas id="map" width="800" height="400" style="background:#cde"></canvas><p id="zoom">0</p><div style="height:2000px"></div>
<script>let z = 0; document.getElementById('map').addEventListener('wheel', e => { e.preventDefault(); z += e.deltaY; document.getElementById('zoom').textContent = String(z) }, { passive: false })</script>`))
      if (path === '/leftover') return send('text/html', page('Leftover', `
<article>
  <h1>Core story</h1>
  <p id="story">The page itself stays readable.</p>
  <p id="end" style="margin-top:200vh">End of the story</p>
</article>
<script>
  const gate = document.createElement('div')
  gate.className = 'acme-gate'
  gate.id = 'acme-gate'
  gate.textContent = 'Publisher leftover overlay'
  gate.style.cssText = 'position:fixed;inset:0;background:#fff;z-index:9'
  document.body.appendChild(gate)
  document.documentElement.style.overflow = 'hidden'
  document.body.style.overflow = 'hidden'
  document.body.style.height = '100vh'
  const block = e => { if (!(e.target instanceof Element) || !e.target.closest('#acme-gate')) e.preventDefault() }
  document.addEventListener('wheel', block, { passive: false })
</script>`))
      if (path === '/wall') return send('text/html', page('Wall', `
<script>window.env={"enablePaywall":true,"disablePaywall":false,"meterPaywallOff":false,"regwallOff":false}</script>
<article class="article" data-show-paywall="true">
  <h1>Core story</h1>
  <p id="story">The page itself stays readable.</p>
  <p id="end" style="margin-top:200vh">End of the story</p>
</article>
<div data-area="paywall" id="static-wall">Jetzt Artikel freischalten</div>
<script>
  const wall = document.createElement('div')
  wall.className = 'regwall-gate'
  wall.innerHTML = '<div class="regwall-gate__modal">Subscribe to keep reading</div>'
  document.body.appendChild(wall)
  document.querySelector('article')?.classList.add('user-account-reg-wall--activated')
  document.documentElement.style.overflow = 'hidden'
  document.body.style.overflow = 'hidden'
  document.body.style.position = 'static'
  document.body.style.height = '100vh'
  const block = e => { if (!(e.target instanceof Element) || !e.target.closest('.regwall-gate__modal')) e.preventDefault() }
  document.addEventListener('wheel', block, { passive: false })
  document.addEventListener('touchmove', block, { passive: false })
</script>`))
      // Never at rest: an answer that never comes, and something that always moves
      if (path === '/api/never') return
      if (path === '/restless') return send('text/html', page('Restless', `<h1>Restless</h1><button id="count">0</button> <i id="clock"></i>
<script>fetch('/api/never'); setInterval(() => { document.getElementById('clock').textContent = String(Math.random()) }, 20); document.getElementById('count').onclick = e => { e.target.textContent = String(Number(e.target.textContent) + 1) }</script>`))
      if (path === '/inner') return send('text/html', page('Inner', '<button id="in" onclick="this.textContent = \'inner clicked\'">inner</button>'))
      if (path === '/sent') {
        let body = ''
        for await (const c of req) body += c
        return send('text/html', page('Sent', `<h1>Got ${body.replace(/[^\w=]/g, '')}</h1>`))
      }
      return res.writeHead(404).end()
    })()
  })
  const wss = new WebSocketServer({ server, path: '/live' })
  wss.on('connection', ws => {
    counts.sockets = (counts.sockets ?? 0) + 1
    ws.send('welcome')
    ws.on('message', m => { counts.messages = (counts.messages ?? 0) + 1; ws.send(`echo ${m}`) })
  })
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r))
  return {
    url: `http://127.0.0.1:${(server.address() as { port: number }).port}`, counts, asked,
    close: () => { wss.clients.forEach(c => c.terminate()); server.closeAllConnections(); server.close() },
  }
}
