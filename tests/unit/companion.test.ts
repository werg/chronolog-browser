// SPDX-License-Identifier: MIT
// The companion without browsers: what copies of a page get, and what a dishonest member cannot.
import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { gunzipSync } from 'node:zlib'
import WebSocket, { WebSocketServer } from 'ws'
import { Bridge, BRIDGE_PROTOCOL } from '../../src/companion/bridge.js'
import { Companion } from '../../src/companion/companion.js'
import { NetworkGuard } from '../../src/companion/net-guard.js'
import { decodeFrame, encodeFrame, joiner, packets, type Frame, type Head } from '../../src/shared/wire.js'
import { applyChanges, type Changes } from '../../src/shared/changes.js'
import { siteBrowser } from '../browser.js'
import type { PageHead } from '../../src/types.js'

const NONE = new Uint8Array(0)

async function start(t: TestContext, handler: http.RequestListener, show = true): Promise<{ site: string; c: Companion; say(peer: string, head: Head, body?: Uint8Array): Promise<void>; next(peer: string, ...types: string[]): Promise<Frame>; page: PageHead }> {
  const server = http.createServer(handler)
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r))
  const site = `http://127.0.0.1:${(server.address() as { port: number }).port}`
  const guard = new NetworkGuard({ allowPrivate: true })
  const browser = siteBrowser(guard)
  const c = new Companion({ url: site, guard, browser, ask: false })
  t.after(async () => { await c.close(); await browser.close(); server.closeAllConnections(); server.close() })
  const got: Frame[] = []
  const waiting: Array<() => void> = []
  c.on('frame', (b: Uint8Array) => { got.push(decodeFrame(b)); for (const go of waiting.splice(0)) go() })
  const next = async (peer: string, ...types: string[]): Promise<Frame> => {
    for (;;) {
      const i = got.findIndex(f => f.head.peer === peer && types.includes(f.head.t))
      if (i !== -1) return got.splice(i, 1)[0]
      await new Promise<void>(r => { waiting.push(r) })
    }
  }
  const say = (peer: string, head: Head, body = NONE): Promise<void> => c.receive({ head: { ...head, peer, author: peer || 'host' }, body })
  c.attach('host')
  await say('', { t: 'hello' })
  const { head } = await next('', 'page')
  if (show) await say('', { t: 'prepare', on: false })
  return { site, c, say, next, page: head.page as PageHead }
}
const body = ({ head, body: b }: Frame): string => new TextDecoder().decode(head.gz ? gunzipSync(b) : b)

test('copies read for themselves; asking together costs one request, and late joiners get what the hoster\'s copy got', async t => {
  let hits = 0
  const { site, say, next, page } = await start(t, (req, res) => res.end(req.url === '/n' ? String(++hits) : '<p>hi'))
  await say('m1', { t: 'hello' })
  const ask = { t: 'fetch', id: 1, page: page.id, url: `${site}/n`, from: site }
  await Promise.all([say('', { ...ask, n: -1 }), say('m1', { ...ask, n: -1 })])
  assert.deepEqual([body(await next('', 'reply')), body(await next('m1', 'reply'))], ['1', '1'])
  await say('', { ...ask, n: -1 })
  assert.equal(body(await next('', 'reply')), '2')
  await new Promise(r => setTimeout(r, 3100))
  await say('m1', { ...ask, n: -1 })
  assert.equal(body(await next('m1', 'reply')), '3', 'read anew')
  // A late joiner repeats the page from the start.
  await say('m2', { t: 'hello' })
  await say('m2', { ...ask, n: 0 })
  await say('m2', { ...ask, n: 1 })
  assert.deepEqual([body(await next('m2', 'reply')), body(await next('m2', 'reply'))], ['1', '2'])
  assert.equal(hits, 3)
})

test('the next open starts from the hoster\'s storage, and a guest write stays off it', async t => {
  const { site, say, next, page } = await start(t, (_req, res) => res.end('<p>hi'))
  assert.deepEqual(page.storage, { local: {}, session: {} })
  await say('m1', { t: 'hello' })
  await say('m1', { t: 'storage', kind: 'local', op: 'set', key: 'visits', value: '8', url: site })
  await say('', { t: 'storage', kind: 'local', op: 'set', key: 'visits', value: '3', url: site })
  await say('', { t: 'open', url: site })
  const again = (await next('', 'page')).head.page as PageHead
  assert.deepEqual(again.storage, { local: { visits: '3' }, session: {} })
})

test('a submission goes out once, from the copy of the person who made it', async t => {
  let posts = 0
  const { site, say, next, page } = await start(t, (req, res) => { if (req.method === 'POST') posts++; res.end('<p>hi') })
  await say('m1', { t: 'hello' })
  const post = { t: 'fetch', id: 1, page: page.id, url: `${site}/post`, method: 'POST', from: site, op: 'op1', k: 0 }
  const repeated = say('', { ...post, mine: false })
  await new Promise(r => setTimeout(r, 50))
  assert.equal(posts, 0, 'a copy that repeats an action never submits')
  await say('m1', { ...post, mine: true })
  await repeated
  await say('m1', { ...post, mine: true })
  assert.equal(posts, 1)
  await Promise.all([next('', 'reply'), next('m1', 'reply')])
})

test('where the hoster is signed in, a member gets only what the hoster\'s copy asked for', async t => {
  const seen: string[] = []
  const { site, say, next, page } = await start(t, (req, res) => {
    seen.push(`${req.url} ${req.headers.cookie ?? ''}`)
    // Everyone gets a cookie of their own. The hoster's is the first.
    res.setHeader('set-cookie', `sid=visitor-${seen.length}; HttpOnly`).end('<p>hi')
  })
  await say('m1', { t: 'hello' })
  await say('', { t: 'signed-in', url: site })
  await say('m1', { t: 'asset', id: 1, page: page.id, url: `${site}/private.png`, kind: 'raw', from: site })
  // Firefox looks for an icon first, and gets a cookie with it.
  const asked = seen.find(s => s.startsWith('/private.png'))!
  assert.ok(asked && !/visitor-1$/.test(asked) && !page.cookies.length, `downloaded without the hoster's cookies: ${seen.join(', ')}`)
  await say('', { t: 'asset', id: 9, page: page.id, url: `${site}/own.png`, kind: 'raw', from: site })
  assert.match(seen.find(s => s.startsWith('/own.png'))!, /visitor-\d+$/, 'and with them for the hoster')
  const mail = { t: 'fetch', id: 2, page: page.id, url: `${site}/mail`, from: site, n: -1 }
  const waiting = say('m1', mail)
  await new Promise(r => setTimeout(r, 50))
  assert.ok(!seen.some(s => s.startsWith('/mail')))
  await say('', mail)
  await waiting
  assert.equal(seen.filter(s => s.startsWith('/mail')).length, 1)
  await next('m1', 'reply')
  await say('m1', { ...mail, id: 3, from: 'https://elsewhere.example/' })
  for (let f = await next('m1', 'reply'); ; f = await next('m1', 'reply')) if (f.head.id === 3) { assert.equal(f.head.status, 502); break }
})

test('after a submission nobody gets an answer from before it', async t => {
  let state = 'old'
  const { site, say, next, page } = await start(t, (req, res) => { if (req.method === 'POST') state = 'new'; res.end(state) })
  await say('m1', { t: 'hello' })
  const read = { t: 'fetch', page: page.id, url: `${site}/state`, from: site, n: -1 }
  await say('', { ...read, id: 1 })
  assert.equal(body(await next('', 'reply')), 'old')
  await say('m1', { t: 'fetch', id: 2, page: page.id, url: `${site}/set`, method: 'POST', from: site, op: 'o', k: 0, mine: true })
  await next('m1', 'reply')
  await say('m1', { ...read, id: 3 })
  assert.equal(body(await next('m1', 'reply')), 'new')
})

test('the hoster can open a signed-in site to the others, and close it again', async t => {
  const { site, say, next, page } = await start(t, (req, res) => { res.setHeader('set-cookie', 'sid=1234567890; HttpOnly').end(`${req.url} ${req.headers.cookie ? 'in' : 'out'}`) })
  await say('m1', { t: 'hello' })
  await say('', { t: 'signed-in', url: site })
  let told = await next('', 'personal')
  while (!(told.head.sites as unknown[]).length) told = await next('', 'personal')
  assert.deepEqual(told.head.sites, [{ site: '127.0.0.1', open: false }])
  await say('m1', { t: 'lend', site: '127.0.0.1', open: true })
  const mail = { t: 'fetch', page: page.id, url: `${site}/mail`, from: site, n: -1 }
  const waiting = say('m1', { ...mail, id: 1 })
  assert.equal(await Promise.race([waiting.then(() => 'answered'), new Promise(r => setTimeout(r, 300, 'held'))]), 'held', 'a member cannot open it')
  await say('', { t: 'lend', site: '127.0.0.1', open: true })
  await waiting
  assert.equal(body(await next('m1', 'reply')), '/mail in')
  await say('', { t: 'lend', site: '127.0.0.1', open: false })
  // By themselves they then see it signed out.
  await say('m1', { t: 'alone', on: true })
  await say('m1', { t: 'open', url: `${site}/other`, alone: true })
  await next('m1', 'page')
  assert.match(body(await next('m1', 'page')), /\/other out/)
})

test('"Just me": pages of one\'s own, and no submissions', async t => {
  let posts = 0
  const { site, c, say, next, page } = await start(t, (req, res) => { if (req.method === 'POST') posts++; res.setHeader('content-type', 'text/html').end(`<p>${req.url}`) })
  await say('m1', { t: 'hello' })
  await next('m1', 'page')
  await say('m1', { t: 'open', url: `${site}/sly`, alone: true })
  await say('m1', { t: 'alone', on: true })
  await say('m1', { t: 'open', url: `${site}/mine`, method: 'POST', alone: true }, new Uint8Array([1]))
  const own = await next('m1', 'page')
  assert.match(body(own), /\/mine/)
  const mine = (own.head.page as PageHead).id
  // With or without saying so, nothing goes out from there.
  for (const alone of [true, false]) {
    await say('m1', { t: 'fetch', id: 5, page: mine, url: `${site}/post`, method: 'POST', from: site, op: `o${alone}`, mine: true, alone })
    assert.equal((await next('m1', 'reply')).head.status, 403)
  }
  assert.equal(posts, 0)
  await say('m2', { t: 'hello' })
  assert.equal(((await next('m2', 'page')).head.page as PageHead).id, page.id, 'the others stay where they are')
  await say('m2', { t: 'fetch', id: 6, page: mine, url: `${site}/x`, from: site })
  assert.equal((await next('m2', 'reply')).head.status, 410)
  // The page they left stays usable for the one who still has it open.
  await say('m2', { t: 'alone', on: true })
  await c.open({ url: `${site}/next` })
  await say('m2', { t: 'fetch', id: 7, page: page.id, url: `${site}/x`, from: site, alone: true })
  assert.equal((await next('m2', 'reply')).head.status, 200)
  await say('m2', { t: 'alone', on: false })
  await say('m2', { t: 'fetch', id: 8, page: page.id, url: `${site}/x`, from: site })
  assert.equal((await next('m2', 'reply')).head.status, 410)
})

test('connections: one each, until someone acts over one', async t => {
  const { site, say, next, page } = await start(t, (_req, res) => res.end('<p>hi'))
  const heard: string[] = []
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' })
  await new Promise(r => wss.on('listening', r))
  t.after(() => { for (const w of wss.clients) w.terminate(); wss.close() })
  let n = 0
  wss.on('connection', ws => { const id = ++n; ws.on('message', m => { heard.push(`${id} ${m}`); ws.send(`${id} got ${m}`) }) })
  const url = `ws://127.0.0.1:${(wss.address() as { port: number }).port}/`
  const open = (peer: string, count = 0) => say(peer, { t: 'ws-open', page: page.id, copy: 1, key: `|${url}|${count}`, url, from: site })
  const send = (peer: string, text: string, more: object, count = 0) => say(peer, { t: 'ws-send', copy: 1, key: `|${url}|${count}`, ...more }, new TextEncoder().encode(text))
  await say('m1', { t: 'hello' })
  await Promise.all([open(''), open('m1')])
  await Promise.all([next('', 'ws-opened'), next('m1', 'ws-opened')])
  await Promise.all([send('', 'a', { i: 0 }), send('m1', 'b', { i: 0 })])
  const [a, b] = [body(await next('', 'ws-message')), body(await next('m1', 'ws-message'))]
  assert.notEqual(a[0], b[0], 'two connections')
  await send('', 'click', { op: 'o1', k: 0, mine: false })
  await send('m1', 'click', { op: 'o1', k: 0, mine: true })
  assert.equal((await next('', 'ws-closed')).head.key, `|${url}|0`)
  await open('', 1)
  await next('', 'ws-opened')
  assert.equal(body(await next('', 'ws-message')), b, 'from its beginning')
  assert.equal(body(await next('', 'ws-message')), `${b[0]} got click`)
  assert.equal(heard.filter(h => h.endsWith('click')).length, 1)
})

test('a member hears back at once, even before the page is there', async t => {
  const { say, next } = await start(t, (_req, res) => res.end('<p>hi'))
  await say('m1', { t: 'hello' })
  assert.ok(await next('m1', 'welcome'))
})

test('blobs are sent once per member, packed', async t => {
  const script = `const x = '${'x'.repeat(5000)}'`
  const { site, say, next, page } = await start(t, (req, res) => req.url === '/a.js' ? res.setHeader('content-type', 'text/javascript').end(script) : res.setHeader('content-type', 'text/html').end('<script src=/a.js></script>'))
  assert.equal(page.needs[0].url, `${site}/a.js`)
  const blob = await next('', 'blob')
  assert.ok(blob.head.gz && blob.body.length < 200)
  await say('m1', { t: 'hello', has: [blob.head.hash] })
  await next('m1', 'page')
  await say('m1', { t: 'asset', id: 1, page: page.id, url: `${site}/a.js`, kind: 'script', from: site })
  assert.equal((await next('m1', 'reply')).head.hash, blob.head.hash)
})

test('frames survive packets of any size', () => {
  const frame = encodeFrame({ t: 'x', n: 1 }, crypto.getRandomValues(new Uint8Array(60_000)))
  const big = new Uint8Array(500_000)
  for (const b of [NONE, big, new Uint8Array(200_000)]) {
    const join = joiner()
    const out = [...packets(encodeFrame({ t: 'y' }, b))].map(join)
    assert.equal(out.at(-1)!.body.length, b.length)
    assert.ok(out.slice(0, -1).every(f => f === null))
  }
  assert.equal(decodeFrame(frame).body.length, 60_000)
  assert.throws(() => decodeFrame(new Uint8Array([0, 0, 1, 0, 1])))
  assert.throws(() => { const join = joiner(1000); for (const p of packets(encodeFrame({ t: 'z' }, big))) join(p) }, /too large/)
})

test('the bridge: right code, one origin, loopback names only, and few guesses', async t => {
  const bridge = new Bridge({ port: 0 })
  await bridge.start()
  t.after(() => bridge.close())
  const dial = (code: string, { origin = 'https://room.example', host }: { origin?: string; host?: string } = {}): Promise<string> => new Promise(resolve => {
    const ws = new WebSocket(`ws://127.0.0.1:${bridge.port}`, BRIDGE_PROTOCOL, { origin, headers: host ? { host } : {} })
    ws.on('open', () => ws.send(JSON.stringify({ code, device: 'd' })))
    ws.on('message', m => { resolve(String(m)); ws.close() })
    ws.on('close', c => resolve(String(c)))
    ws.on('unexpected-response', (_q, res) => resolve(String(res.statusCode)))
    ws.on('error', () => {})
  })
  const wrong = bridge.code === '00000000' ? '1' : '00000000'
  assert.equal(await dial(bridge.code, { host: 'evil.example' }), '421')
  assert.equal(await dial(bridge.code, { origin: 'http://evil.example' }), '403')
  assert.equal(await dial(wrong), '4401')
  assert.equal(await dial(bridge.code), 'paired')
  assert.equal(await dial(bridge.code, { origin: 'https://other.example' }), '403')
  for (let i = 0; i < 10; i++) assert.equal(await dial(wrong), '4401')
  assert.equal(await dial(bridge.code), '429')
})

test('while the hoster gets the page ready, a member gets nothing of it, whatever they ask for', async t => {
  let hits = 0
  const { site, say, next, page } = await start(t, (req, res) => { if (req.url !== '/') hits++; res.end('<p>hi') }, false)
  await say('m1', { t: 'hello' })
  await next('m1', 'preparing')
  await say('m1', { t: 'alone', on: true })
  await say('m1', { t: 'open', url: `${site}/sly` })
  await say('m1', { t: 'open', url: `${site}/sly`, alone: true })
  await say('m1', { t: 'prepare', on: false })
  await say('m1', { t: 'hide', selector: 'p', label: '', off: true })
  await say('m1', { t: 'fetch', id: 1, page: page.id, url: `${site}/n`, from: site, n: 0 })
  assert.equal((await next('m1', 'reply')).head.status, 410)
  assert.equal(hits, 0)
  await say('', { t: 'prepare', on: false })
  assert.equal(((await next('m1', 'page')).head.page as PageHead).id, page.id, 'then it is the very same page')
})

test('what members can load from the site by themselves they do, unless the hoster does not want that', { timeout: 30_000 }, async t => {
  const script = Array.from({ length: 1_500 }, (_, i) => `function f${i}(a) { return a > ${Math.sin(i)} ? window.location.href : ${Math.cos(i)} }`).join('\n')
  const { site, say, next, page } = await start(t, (req, res) => {
    const path = req.url!
    if (path === '/moved.jpg') return res.writeHead(302, { location: '/open-there.jpg' }).end()
    if (!/\.(?:jpg|js|woff2)/.test(path)) return res.end('<p>hi')
    res.writeHead(200, { 'content-type': path.endsWith('.js') ? 'text/javascript' : path.endsWith('.woff2') ? 'font/woff2' : 'image/jpeg', ...(path.startsWith('/open') ? { 'access-control-allow-origin': '*' } : {}) })
    res.end(path.endsWith('.js') ? script : path.repeat(2_000))
  })
  let id = 0
  const get = async (peer: string, path: string, kind = 'raw'): Promise<Frame> => {
    await say(peer, { t: 'asset', id: ++id, page: page.id, url: site + path, kind, from: site })
    const { hash } = (await next(peer, 'reply')).head
    const got = await next(peer, 'offer', 'blob')
    assert.equal(got.head.hash, hash)
    return got
  }
  const how = async (peer: string, path: string): Promise<string> => (await get(peer, path)).head.t
  for (const m of ['m1', 'm2', 'm3', 'm4']) await say(m, { t: 'hello' })
  await say('m1', { t: 'direct', on: false })
  assert.equal(await how('m1', '/open1.jpg'), 'offer', 'not for a member to decide')
  await say('', { t: 'direct', on: false })
  assert.equal(await how('m1', '/open2.jpg'), 'blob', 'the hoster does not want it')
  await say('', { t: 'direct', on: true })

  // The site says that anyone may have it.
  assert.equal(await how('', '/open1.jpg'), 'blob')
  const offer = await get('m2', '/open1.jpg')
  assert.deepEqual([offer.head.url, offer.head.size, offer.head.changed, offer.body.length], [`${site}/open1.jpg`, 20_000, false, 0])
  assert.equal((await get('m2', '/moved.jpg')).head.url, `${site}/open-there.jpg`, 'led there')

  // Of a script only the changes go out.
  const changed = await get('m2', '/open.js', 'script')
  const whole = await get('', '/open.js', 'script')
  assert.equal(changed.head.t, 'offer')
  assert.ok(changed.body.length < whole.body.length / 2, `${changed.body.length} of ${whole.body.length}`)
  assert.equal(applyChanges(script, JSON.parse(gunzipSync(changed.body).toString()) as Changes), body(whole))

  // It cannot get them after all: they come from here, and after a few no longer have to be asked for.
  const bad: Frame[] = []
  for (const n of [3, 4, 5]) bad.push(await get('m1', `/open${n}.jpg`))
  for (const { head } of bad) {
    assert.equal(head.t, 'offer')
    await say('m1', { t: 'need', hash: head.hash })
    assert.equal((await next('m1', 'blob')).head.hash, head.hash)
  }
  assert.equal(await how('m1', '/open6.jpg'), 'blob')

  // The site says nothing: the first that comes back tells.
  const trial = await get('m3', '/a.jpg')
  assert.equal(trial.head.t, 'offer')
  assert.equal(await how('m3', '/b.jpg'), 'offer', 'pages ask for many at once')
  await say('m3', { t: 'got', hash: trial.head.hash })
  const single = await get('m3', '/c.jpg')
  assert.equal(single.head.t, 'offer')
  await say('m3', { t: 'need', hash: single.head.hash })
  await next('m3', 'blob')
  assert.equal(await how('m3', '/d.jpg'), 'offer', 'one that differs says nothing about the rest')
  const differs = await get('m2', '/a.jpg')
  await say('m2', { t: 'need', hash: differs.head.hash, read: true })
  await next('m2', 'blob')
  assert.equal(await how('m2', '/b.jpg'), 'offer', 'it may read there, only that one was different')
  const other = await get('m4', '/a.jpg')
  assert.equal(await how('m4', '/a.woff2'), 'offer', 'another kind of file is another matter')
  await say('m4', { t: 'need', hash: other.head.hash })
  await next('m4', 'blob')
  assert.equal(await how('m4', '/b.jpg'), 'blob')
  assert.equal(await how('m4', '/open1.jpg'), 'offer', 'this one the site did mark')

  // Where the hoster is signed in, everything comes from here.
  await say('', { t: 'signed-in', url: site })
  await say('', { t: 'lend', site: '127.0.0.1', open: true })
  assert.equal(await how('m3', '/open9.jpg'), 'blob')
})

test('a file that scripts load goes to each tab once, and tabs are told what to forget', { timeout: 20_000 }, async t => {
  const { site, say, next, page } = await start(t, (req, res) => { if (req.url === '/') res.end('<p>hi'); else res.setHeader('content-type', 'video/mp4').end('x'.repeat(9_000)) })
  await say('', { t: 'direct', on: false })
  await say('m1', { t: 'hello', has: [['old', 100_000_000], ['older', 40_000_000]] })
  const ask = { t: 'fetch', page: page.id, url: `${site}/film`, from: site, n: -1 }
  await say('', { ...ask, id: 1 })
  await say('m1', { ...ask, id: 1 })
  const blob = await next('m1', 'blob')
  assert.equal(blob.body.length, 9_000)
  assert.deepEqual((await next('m1', 'drop')).head.hashes, ['old'])
  const first = await next('m1', 'reply')
  assert.deepEqual([first.head.file, first.body.length], [blob.head.hash, 0])
  let more = false
  void next('m1', 'blob').then(() => { more = true })
  await say('m1', { ...ask, id: 2 })
  assert.equal((await next('m1', 'reply')).head.file, blob.head.hash)
  assert.equal(more, false)
})
