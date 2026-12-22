// SPDX-License-Identifier: MIT
// A site with one of everything a shared page has to get right.
import http from 'node:http'
import { WebSocketServer } from 'ws'

export interface TestSite { url: string; counts: Record<string, number>; close(): void }

const page = (title: string, body: string): string => `<!doctype html><html><head><title>${title}</title><link rel="stylesheet" href="/style.css"></head><body>${body}</body></html>`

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
  const server = http.createServer((req, res) => {
    void (async () => {
      const path = (req.url ?? '/').split('?')[0]
      const key = `${req.method} ${path}`
      counts[key] = (counts[key] ?? 0) + 1
      const send = (type: string, body: string, headers: http.OutgoingHttpHeaders = {}): unknown => res.writeHead(200, { 'content-type': type, ...headers }).end(body)
      if (path === '/') return send('text/html', HOME, { 'set-cookie': ['sid=http-only-secret; HttpOnly', 'theme=dark'], 'x-frame-options': 'DENY', 'content-security-policy': "default-src 'self'; frame-ancestors 'none'" })
      if (path === '/analytics.js') return send('text/javascript', 'window.__tracked = 1')
      if (path === '/old.js') return send('text/javascript', 'window.__old = 1')
      if (path === '/style.css') return send('text/css', '@import "/more.css"; h1 { color: rgb(1, 2, 3) }')
      if (path === '/more.css') return send('text/css', '#next { background: url(pic.svg) }')
      if (path === '/pic.svg') return send('image/svg+xml', '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect width="10" height="10" fill="red"/></svg>')
      if (path === '/lazy.js') return send('text/javascript', "import { word } from './word.js'; export const say = () => word + ' ' + new URL(import.meta.url).pathname")
      if (path === '/word.js') return send('text/javascript', "export const word = 'lazy'")
      if (path === '/worker.js') return send('text/javascript', 'onmessage = e => postMessage(e.data * 2 + 2 + location.pathname)')
      if (path === '/dyn') return send('text/html', page('Dyn', `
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
      if (path === '/dyn-lib.js') return send('text/javascript', 'self.lib = "lib"')
      if (path === '/api/feed') return send('text/plain', `feed ${counts[key]} ${Math.random()}`)
      if (path === '/api/save') return send('text/plain', String(counts[key]))
      if (path === '/api/ticks') {
        res.writeHead(200, { 'content-type': 'text/event-stream' }).write('data: tick 1\n\n')
        return setTimeout(() => res.write('data: tick 2\n\n'), 150)
      }
      if (path === '/next') return send('text/html', page('Next', `<h1>Next page</h1><p>${req.url}</p><a id="home" href="/">Home</a>`))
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
    url: `http://127.0.0.1:${(server.address() as { port: number }).port}`, counts,
    close: () => { wss.clients.forEach(c => c.terminate()); server.closeAllConnections(); server.close() },
  }
}
