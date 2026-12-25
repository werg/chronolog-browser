// SPDX-License-Identifier: MIT
// What leaves the hoster's computer, with whose cookies, and who has to agree.
import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { spawn } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium, firefox, webkit, type Page } from 'playwright'
import { Fetcher, type FetcherOptions, type PageRequest } from '../../src/companion/fetcher.js'
import { NetworkGuard, isPublicAddress } from '../../src/companion/net-guard.js'
import { SiteBrowser, asSent } from '../../src/companion/browser.js'
import { LOADS, siteBrowser } from '../browser.js'
import type { Approval } from '../../src/types.js'

test('isPublicAddress refuses every private, reserved and embedded form', () => {
  for (const a of ['127.0.0.1', '127.9.9.9', '10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.1.1', '169.254.169.254', '100.64.0.1',
    '0.0.0.0', '224.0.0.1', '255.255.255.255', '::1', '::', 'fe80::1', 'fe80::1%eth0', 'fc00::1', 'fd00:ec2::254', 'ff02::1',
    '::ffff:127.0.0.1', '::ffff:7f00:1', '::ffff:169.254.169.254', '64:ff9b::a9fe:a9fe', '2002:7f00:1::', '2001:db8::1', 'nonsense']) {
    assert.equal(isPublicAddress(a), false, a)
  }
  for (const a of ['1.1.1.1', '8.8.8.8', '172.32.0.1', '2606:4700:4700::1111', '2001:4860:4860::8888', '::ffff:8.8.8.8', '64:ff9b::808:808']) {
    assert.equal(isPublicAddress(a), true, a)
  }
})

test('NetworkGuard blocks literals, encodings, schemes and private DNS answers', async () => {
  const guard = new NetworkGuard({
    lookupAll: async host => (host === 'mixed.test'
      ? [{ address: '8.8.8.8', family: 4 }, { address: '10.0.0.1', family: 4 }]
      : host === 'evil.test' ? [{ address: '169.254.169.254', family: 4 }] : [{ address: '1.1.1.1', family: 4 }]),
  })
  for (const url of ['http://127.0.0.1/', 'http://2130706433/', 'http://0x7f.1/', 'http://0177.0.0.1/', 'http://[::1]/', 'http://[::ffff:7f00:1]/',
    'http://localhost/', 'http://localhost./', 'http://a.localhost/', 'http://169.254.169.254/latest/meta-data/', 'file:///etc/passwd',
    'gopher://x/', 'http://user:pw@example.com/', 'http://evil.test/', 'http://mixed.test/']) {
    assert.equal(await guard.isUrlAllowed(url), false, url)
  }
  assert.equal(await guard.isUrlAllowed('https://fine.test/'), true)
  await assert.rejects(guard.connect('evil.test', 80), /Blocked destination/, 'the socket lookup itself must refuse')
})

async function upstream(t: TestContext, handler: http.RequestListener): Promise<string> {
  const server = http.createServer(handler)
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r))
  t.after(() => { server.closeAllConnections(); server.close() })
  return `http://127.0.0.1:${(server.address() as { port: number }).port}`
}
const get = (url: string, more: Partial<PageRequest> = {}): PageRequest => ({ url, method: 'GET', headers: {}, body: null, from: url, ...more })
const guard = new NetworkGuard({ allowPrivate: true })
const make = (t: TestContext, more: Partial<FetcherOptions> = {}, profile?: string): Fetcher => {
  const browser = siteBrowser(guard, { profile })
  t.after(() => browser.close())
  return new Fetcher({ guard, browser, ...more })
}
const until = async <T>(get: () => Promise<T>): Promise<T> => {
  for (;;) {
    const got = await get()
    if (got) return got
    await new Promise(r => setTimeout(r, 50))
  }
}
/** A profile in which the hoster has been to `site` before. */
async function signedIn(t: TestContext, site: string, use: () => void): Promise<string> {
  const profile = await mkdtemp(join(tmpdir(), 'cb-profile-'))
  const type = LOADS.name === 'firefox' ? firefox : LOADS.name === 'safari' ? webkit : chromium
  const context = await type.launchPersistentContext(profile, { headless: true, ...(LOADS.name === 'chrome' ? { channel: 'chrome' } : {}) })
  const page = await context.newPage()
  await page.goto(site)
  await page.evaluate(use)
  await context.close()
  t.after(() => rm(profile, { recursive: true, force: true }))
  return profile
}
const text = (bytes: Uint8Array): string => new TextDecoder().decode(bytes)

test('cookies: kept here, sent back to their site only, and scrubbed from answers', async t => {
  const other = await upstream(t, (req, res) => res.end(`other got ${req.headers.cookie}`))
  const site = await upstream(t, (req, res) => {
    if (req.url === '/in') return res.writeHead(302, { 'set-cookie': ['sid=secret-session-1; HttpOnly', 'theme=dark'], location: '/me' }).end()
    if (req.url === '/away') return res.writeHead(302, { location: `${other}/` }).end()
    return res.setHeader('content-type', 'text/plain').end(`you sent ${req.headers.cookie}`)
  })
  // Two hosts, since cookies do not tell ports apart.
  const elsewhere = other.replace('127.0.0.1', 'localhost')
  const f = make(t)
  const me = await f.fetch(get(`${site}/in`, { navigation: true }))
  assert.equal(text(me.bytes), 'you sent sid=[hidden]; theme=dark')
  assert.deepEqual(await f.cookiesForScripts(site), ['theme=dark'])
  assert.equal(text((await f.fetch(get(elsewhere, { from: site }))).bytes), 'other got undefined')
  assert.equal(text((await f.fetch(get(`${site}/me`, { from: elsewhere }))).bytes), 'you sent undefined', 'another site gets no cookies by asking')
})

test('requests are the browser\'s own: who it is, where they come from, and what a script may see', async t => {
  const seen: http.IncomingHttpHeaders[] = []
  const site = await upstream(t, (req, res) => {
    seen.push(req.headers)
    if (req.url === '/form') return void req.on('data', d => res.setHeader('content-type', 'text/plain').end(`form ${d}`))
    if (req.url === '/open') res.setHeader('access-control-allow-origin', String(req.headers.origin))
    res.setHeader('content-type', 'text/plain').end('content')
  })
  const other = site.replace('127.0.0.1', 'localhost')
  const f = make(t)
  await f.fetch(get(`${site}/a`, { navigation: true }))
  assert.match(String(seen.at(-1)!['user-agent']), { chrome: /Chrome/, chromium: /Chrome/, firefox: /Firefox/, safari: /Version\/.*Safari/ }[LOADS.name])
  await f.fetch(get(`${site}/api`, { from: `${site}/a?b=1`, mode: 'cors', method: 'POST', headers: { 'x-own': '1' }, body: new TextEncoder().encode('{}') }))
  assert.deepEqual([seen.at(-1)!.origin, seen.at(-1)!.referer, seen.at(-1)!['x-own']], [site, `${site}/a?b=1`, '1'])
  assert.equal(text((await f.fetch(get(`${other}/open`, { from: site, mode: 'cors' }))).bytes), 'content')
  assert.equal((await f.fetch(get(`${other}/closed`, { from: site, mode: 'cors' }))).failed, true, 'as in any browser')
  assert.deepEqual([(await f.fetch(get(`${other}/closed`, { from: site, mode: 'no-cors' })))].map(r => [r.opaque, r.bytes.length]), [[true, 0]])
  assert.equal(text((await f.fetch(get(`${other}/file`, { from: site }))).bytes), 'content', 'a file that a tag names')
  const form = await f.fetch(get(`${site}/form`, { navigation: true, method: 'POST', from: `${site}/a`, headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new TextEncoder().encode('q=a+b&r=%C3%A9') }))
  assert.equal(text(form.bytes), 'form q=a+b&r=%C3%A9')
  assert.equal(seen.at(-1)!.origin, site)
})

test('a site that first checks its visitor gets to do so, and the page then runs in the browser', async t => {
  let ran = 0
  const site = await upstream(t, (req, res) => {
    res.setHeader('content-type', 'text/html')
    if (req.url === '/ran') { ran++; return res.end() }
    if (/ok=1/.test(req.headers.cookie ?? '')) return res.end('<h1>The page</h1><p id="out"></p><script>document.getElementById("out").textContent = "filled"; fetch("/ran")</script>')
    res.writeHead(403).end('<script>setTimeout(() => { document.cookie = "ok=1"; location.reload() }, 200)</script>One moment')
  })
  const got = await make(t).fetch(get(`${site}/`, { navigation: true }))
  assert.equal(got.status, 200)
  assert.match(text(got.bytes), /The page/)
  assert.match(got.html ?? '', /filled/)
  assert.ok((got.hooks ?? []).some(h => h.kind === 'dom' || h.kind === 'listen' || h.kind === 'timeout'))
  assert.equal(ran, 1)
})

test('a consent wall is refused, and the page it stood in front of is shared', async t => {
  const site = await upstream(t, (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    res.setHeader('content-type', 'text/html')
    if (url.pathname === '/place') {
      if (/chose=accept/.test(req.headers.cookie ?? '')) return res.end('<h1>Accepted everything</h1>')
      if (/chose=reject/.test(req.headers.cookie ?? '')) return res.end('<h1>Lisbon map</h1><p>The river and the castle, with the streets between them.</p>')
      res.writeHead(302, { location: `/consent?continue=${encodeURIComponent('/place')}` }).end()
      return
    }
    if (url.pathname !== '/consent') return res.end('<p>elsewhere</p>')
    if (/chose=reject/.test(req.headers.cookie ?? '')) {
      res.writeHead(302, { location: url.searchParams.get('continue') || '/place' }).end()
      return
    }
    res.end(`<!doctype html><title>Before you continue</title><body>
      <h1>Before you continue</h1>
      <p>We use cookies and data to keep this service working.</p>
      <button id="yes">Accept all</button>
      <button id="no">Reject all</button>
      <script>
        const go = choice => { document.cookie = 'chose=' + choice + '; path=/'; location = new URLSearchParams(location.search).get('continue') || '/place' }
        document.getElementById('yes').onclick = () => go('accept')
        document.getElementById('no').onclick = () => go('reject')
      </script>
    </body>`)
  })
  const got = await make(t).fetch(get(`${site}/consent?continue=${encodeURIComponent('/place')}`, { navigation: true }))
  assert.match(got.url, /\/place/)
  assert.match(got.html ?? '', /Lisbon map/)
  assert.doesNotMatch(got.html ?? '', /Before you continue/)
  assert.doesNotMatch(got.html ?? '', /chose=accept/)
})

test('a page that turns its visitor away is not passed on, but one that says something is', async t => {
  const site = await upstream(t, (req, res) => {
    res.writeHead(req.url === '/away' ? 429 : 403, { 'content-type': 'text/html' })
    res.end(req.url === '/away' ? `<title>Bot or Not?</title><script>${'x()\n'.repeat(500)}</script><p>Show us your human side` : `<script>0</script><p>${'For members only. '.repeat(60)}`)
  })
  const fetcher = make(t)
  const [away, said] = await Promise.all(['/away', '/members'].map(p => fetcher.fetch(get(site + p, { navigation: true }))))
  assert.deepEqual([away.status, away.headers['x-shared-browser']], [429, 'turned-away'])
  assert.match(text(said.bytes), /For members only/)
})

test('storage starts from the hoster and stays with that origin', async t => {
  const site = await upstream(t, (_req, res) => res.end('ok'))
  const other = site.replace('127.0.0.1', 'localhost')
  const profile = await signedIn(t, site, () => { localStorage.visits = '4'; localStorage.theme = 'dark' })
  const lent = make(t, { loginOrigins: new Map([[site, 'interactive']]) }, profile)
  assert.deepEqual(await lent.storageForScripts(site), { local: { visits: '4', theme: 'dark' }, session: {} })
  lent.setStorage('local', 'set', 'visits', '5', site)
  lent.setStorage('local', 'set', 'visits', '9', other)
  assert.deepEqual(await lent.storageForScripts(`${site}/next`), { local: { visits: '5', theme: 'dark' }, session: {} })
  const plain = make(t, {}, profile)
  assert.deepEqual(await plain.storageForScripts(site), { local: {}, session: {} }, 'an unlent site does not take that browser\'s storage')
})

test('lent sign-ins: read-only cannot submit, and nothing leaves on a page\'s own initiative', async t => {
  let posts = 0
  const site = await upstream(t, (req, res) => { if (req.method === 'POST') posts++; res.end(`c=${req.headers.cookie}`) })
  const profile = await signedIn(t, site, () => { document.cookie = 'sid=short; max-age=9999' })
  const post = get(site, { method: 'POST', op: 'o1', author: 'host' })
  const reading = make(t, { loginOrigins: new Map([[site, 'read-only']]) }, profile)
  reading.hoster = 'host'
  assert.equal(text((await reading.fetch(get(site))).bytes), 'c=sid=short')
  assert.equal(text((await reading.fetch(get(site, { navigation: true }))).bytes), 'c=sid=short')
  assert.equal(text((await reading.fetch(get(site, { bare: true }))).bytes), 'c=undefined')
  assert.equal(text((await reading.fetch(get(site, { navigation: true, guest: true }))).bytes), 'c=undefined')
  assert.equal((await reading.fetch(post)).status, 403)
  await reading.close()
  const acting = make(t, { loginOrigins: new Map([[site, 'interactive']]) }, await signedIn(t, site, () => {}))
  acting.hoster = 'host'
  assert.equal((await acting.fetch({ ...post, op: null })).status, 403)
  assert.equal((await acting.fetch(post)).status, 200)
  assert.equal(posts, 1)
})

test('a guest\'s submission waits for the hoster; reads do not', async t => {
  let posts = 0
  const site = await upstream(t, (req, res) => { if (req.method === 'POST') posts++; res.end('ok') })
  const f = make(t)
  f.hoster = 'host'
  const asked: Approval[] = []
  f.on('ask', (a: Approval) => { asked.push(a); f.decide(a.id, asked.length === 1 ? 'deny' : 'origin') })
  const post = get(site, { method: 'POST', op: 'o', author: 'guest' })
  assert.equal((await f.fetch(post)).status, 403)
  assert.equal(posts, 0)
  assert.equal((await f.fetch(post)).status, 200)
  assert.equal((await f.fetch(post)).status, 200)
  assert.equal(asked.length, 2, 'allowed here from then on')
  await f.fetch({ ...post, body: new TextEncoder().encode('{"query":"query A { a }"}') })
  assert.equal(asked.length, 2)
  assert.equal((await make(t, { guard: new NetworkGuard() }).fetch(get('http://169.254.169.254/latest/'))).headers['x-shared-browser'], 'private-address')
})

test('the browser itself cannot reach a private address, whichever way it is led there', async t => {
  let hits = 0
  const inside = await upstream(t, (_req, res) => { hits++; res.setHeader('access-control-allow-origin', '*').end('inside') })
  const site = await upstream(t, (_req, res) => res.writeHead(302, { location: `${inside}/` }).end())
  const strict = new NetworkGuard({ allowOrigins: [site] })
  const browser = siteBrowser(strict)
  t.after(() => browser.close())
  const f = new Fetcher({ guard: strict, browser })
  for (const more of [{ navigation: true }, {}, { mode: 'cors' as const }]) assert.equal((await f.fetch(get(`${site}/`, more))).status >= 400, true)
  assert.equal(hits, 0)
})

test('someone closes the tabs that load the site: it goes on in new ones', async t => {
  const site = await upstream(t, (_req, res) => res.setHeader('content-type', 'text/plain').end('here'))
  const browser = siteBrowser(guard)
  t.after(() => browser.close())
  const f = new Fetcher({ guard, browser })
  for (let i = 0; i < 3; i++) {
    for (const navigation of [true, false]) assert.equal(text((await f.fetch(get(`${site}/`, { navigation }))).bytes), 'here')
    await Promise.all([...(await browser.place('own')).pages].map(page => page.close()))
  }
})

test('a Chrome that already runs: its sign-ins for the sites named, none for the rest, and it goes on afterwards', { skip: !/^chrom/.test(LOADS.name) }, async t => {
  const inside = await upstream(t, (_req, res) => res.end('inside'))
  const site = await upstream(t, (req, res) => req.url === '/away' ? res.writeHead(302, { location: `${inside}/` }).end() : res.setHeader('content-type', 'text/plain').end(`c=${req.headers.cookie}`))
  const other = site.replace('127.0.0.1', 'localhost')
  const profile = await mkdtemp(join(tmpdir(), 'cb-running-'))
  const chrome = spawn(chromium.executablePath(), ['--headless=new', '--no-first-run', '--no-sandbox', '--remote-debugging-port=0', `--user-data-dir=${profile}`, 'about:blank'], { stdio: 'ignore' })
  t.after(async () => {
    const gone = new Promise(resolve => chrome.on('exit', resolve))
    chrome.kill()
    await gone
    await rm(profile, { recursive: true, force: true, maxRetries: 5 })
  })
  const port = await until(async () => Number((await readFile(join(profile, 'DevToolsActivePort'), 'utf8').catch(() => '')).split('\n')[0]))
  /** What the person does in it before and after. */
  const look = async <T>(use: (page: Page) => Promise<T>): Promise<T> => {
    const theirs = await chromium.connectOverCDP(`http://127.0.0.1:${port}`)
    try { return await use(theirs.contexts()[0].pages()[0]) } finally { await theirs.close() }
  }
  await look(async page => { for (const at of [other, site]) { await page.goto(at); await page.evaluate(() => { document.cookie = 'me=1' }) } })
  const strict = new NetworkGuard({ allowOrigins: [site, other] })
  const browser = new SiteBrowser({ guard: strict, cdp: `http://127.0.0.1:${port}` })
  t.after(() => browser.close())
  const f = new Fetcher({ guard: strict, browser, loginOrigins: new Map([[site, 'interactive']]) })
  for (const navigation of [true, false]) {
    assert.equal(text((await f.fetch(get(`${site}/`, { navigation }))).bytes), 'c=me=1')
    assert.equal(text((await f.fetch(get(`${other}/`, { navigation }))).bytes), 'c=undefined')
    const away = await f.fetch(get(`${site}/away`, { navigation }))
    assert.deepEqual([away.failed, text(away.bytes).includes('inside')], [true, false])
  }
  await browser.close()
  assert.deepEqual(await look(async page => page.context().pages().map(p => p.url())), [`${site}/`])
})

test('a server that only tells other sites\' pages who may read its files is asked, once', async t => {
  const asked: string[] = []
  const far = await upstream(t, (req, res) => {
    asked.push(req.method!)
    const { origin } = req.headers
    res.writeHead(200, { 'content-type': 'text/javascript', vary: 'Origin', ...(origin ? { 'access-control-allow-origin': req.url === '/a.js' ? '*' : origin } : {}) }).end('1')
  })
  const closed = await upstream(t, (req, res) => { res.writeHead(200, { 'content-type': 'text/javascript', vary: 'Origin' }).end('1') })
  const browser = siteBrowser(guard)
  t.after(() => browser.close())
  const fetcher = new Fetcher({ guard, browser })
  const from = 'http://page.test/'
  assert.equal((await fetcher.fetch(get(`${far}/a.js`, { from }))).open, 'sure')
  assert.equal((await fetcher.fetch(get(`${far}/b.js`, { from }))).open, 'sure')
  assert.deepEqual(asked.sort(), ['GET', 'GET', 'HEAD'])
  assert.equal((await fetcher.fetch(get(`${closed}/a.js`, { from }))).open, 'maybe')
})

test('text arrives as the site sent it, whether or not it says how it is written', async t => {
  const files: Record<string, [string, Buffer]> = {
    '/utf.css': ['text/css', Buffer.from(".a::before{content:'· “é” 日本 \u{1F600}'}")],
    '/utf.js': ['text/javascript', Buffer.from("x='Zürich · 12 €'")],
    '/said.js': ['text/javascript; charset=utf-8', Buffer.from("x='Zürich · Â·'")],
    '/page': ['text/html', Buffer.from('<!doctype html><p>Zürich · 12 €')],
  }
  const site = await upstream(t, (req, res) => { const [type, body] = files[req.url!] ?? ['text/plain', Buffer.alloc(0)]; res.writeHead(200, { 'content-type': type }).end(body) })
  const fetcher = make(t)
  for (const [path, [, body]] of Object.entries(files)) {
    const got = await fetcher.fetch(get(site + path, { from: 'http://page.test/', ...(path === '/page' ? { navigation: true } : {}) }))
    assert.equal(Buffer.from(got.bytes).toString(), body.toString(), path)
  }
  const western = new Uint8Array([0x78, 0xc3, 0xa9])
  assert.equal(asSent(western, 'text/css'), western, 'an é that is one')
})
