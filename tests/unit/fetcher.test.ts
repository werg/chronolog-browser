// SPDX-License-Identifier: MIT
// What leaves the hoster's computer, with whose cookies, and who has to agree.
import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { Fetcher, type PageRequest } from '../../src/companion/fetcher.js'
import { NetworkGuard, isPublicAddress } from '../../src/companion/net-guard.js'
import { parseSetCookie } from '../../src/companion/set-cookie.js'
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
  await assert.rejects(guard.fetch('http://evil.test/'), /Blocked destination/, 'the socket lookup itself must refuse')
})

test('parseSetCookie keeps rotated sessions and refuses foreign domains', () => {
  const c = parseSetCookie('sid=a=b; Path=/x; HttpOnly; Secure; SameSite=lax; Max-Age=0', 'https://app.site.test/p/q')
  assert.deepEqual(c, { name: 'sid', value: 'a=b', domain: 'app.site.test', path: '/x', httpOnly: true, secure: true, sameSite: 'Lax', expires: 1 })
  assert.equal(parseSetCookie('a=1; Domain=evil.test', 'https://site.test/'), null)
  assert.equal(parseSetCookie('a=1; Domain=site.test', 'https://app.site.test/')?.domain, '.site.test')
})

async function upstream(t: TestContext, handler: http.RequestListener): Promise<string> {
  const server = http.createServer(handler)
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r))
  t.after(() => { server.closeAllConnections(); server.close() })
  return `http://127.0.0.1:${(server.address() as { port: number }).port}`
}
const get = (url: string, more: Partial<PageRequest> = {}): PageRequest => ({ url, method: 'GET', headers: {}, body: null, from: url, ...more })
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
  const f = new Fetcher({ guard: new NetworkGuard({ allowPrivate: true }) })
  const me = await f.fetch(get(`${site}/in`, { navigation: true }))
  assert.equal(text(me.bytes), 'you sent sid=[hidden]; theme=dark')
  assert.deepEqual(await f.cookiesForScripts(site), ['theme=dark'])
  assert.equal(text((await f.fetch(get(elsewhere, { from: site }))).bytes), 'other got undefined')
  assert.equal(text((await f.fetch(get(`${site}/me`, { from: elsewhere }))).bytes), 'you sent undefined', 'another site gets no cookies by asking')
})

test('storage starts from the hoster and stays with that origin', async t => {
  const site = await upstream(t, (_req, res) => res.end('ok'))
  const other = site.replace('127.0.0.1', 'localhost')
  const login = {
    cookies: async () => [],
    setCookies: async () => {},
    storage: async () => ({ local: { visits: '4', theme: 'dark' }, session: { step: '2' } }),
  }
  const lent = new Fetcher({ guard: new NetworkGuard({ allowPrivate: true }), login, loginOrigins: new Map([[site, 'interactive']]) })
  assert.deepEqual(await lent.storageForScripts(site), { local: { visits: '4', theme: 'dark' }, session: { step: '2' } })
  lent.setStorage('local', 'set', 'visits', '5', site)
  lent.setStorage('local', 'set', 'visits', '9', other)
  assert.deepEqual(await lent.storageForScripts(`${site}/next`), { local: { visits: '5', theme: 'dark' }, session: { step: '2' } })
  const plain = new Fetcher({ guard: new NetworkGuard({ allowPrivate: true }), login })
  assert.deepEqual(await plain.storageForScripts(site), { local: {}, session: {} }, 'an unlent site does not take that browser\'s storage')
})

test('lent sign-ins: read-only cannot submit, and nothing leaves on a page\'s own initiative', async t => {
  let posts = 0
  const site = await upstream(t, (req, res) => { if (req.method === 'POST') posts++; res.end(`c=${req.headers.cookie}`) })
  const login = { cookies: async () => [{ name: 'sid', value: 'short', domain: '127.0.0.1', path: '/', httpOnly: true }], setCookies: async () => {} }
  const make = (mode: 'read-only' | 'interactive'): Fetcher => new Fetcher({ guard: new NetworkGuard({ allowPrivate: true }), login, loginOrigins: new Map([[site, mode]]) })
  const post = get(site, { method: 'POST', op: 'o1', author: 'host' })
  const reading = make('read-only')
  reading.hoster = 'host'
  assert.equal(text((await reading.fetch(get(site))).bytes), 'c=sid=short')
  assert.equal(text((await reading.fetch(get(site, { bare: true }))).bytes), 'c=undefined')
  assert.equal((await reading.fetch(post)).status, 403)
  const acting = make('interactive')
  acting.hoster = 'host'
  assert.equal((await acting.fetch({ ...post, op: null })).status, 403)
  assert.equal((await acting.fetch(post)).status, 200)
  assert.equal(posts, 1)
})

test('a guest\'s submission waits for the hoster; reads do not', async t => {
  let posts = 0
  const site = await upstream(t, (req, res) => { if (req.method === 'POST') posts++; res.end('ok') })
  const f = new Fetcher({ guard: new NetworkGuard({ allowPrivate: true }) })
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
  assert.equal((await new Fetcher({ guard: new NetworkGuard() }).fetch(get('http://169.254.169.254/latest/'))).headers['x-shared-browser'], 'private-address')
})
