/// <reference lib="dom" />
/// <reference lib="dom.iterable" />
// SPDX-License-Identifier: MIT
// Who may do what, what stays private, and what happens when people act at the same moment or leave.
import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { frameOf, logOf, openRoom, until } from './room.js'
import { startSite } from './site.js'

test('watching, passwords and the sandbox', { timeout: 80_000 }, async (t: TestContext) => {
  const site = await startSite()
  t.after(() => site.close())
  const room = await openRoom({ site: site.url })
  t.after(() => room.close())
  const [ada, bob] = await Promise.all([room.open('Ada'), room.open('Bob')])
  await room.linked(ada, bob)

  await t.test('a wrong code is refused', async () => {
    await room.pair(ada, { code: room.share.code === '00000000' ? '1' : '00000000' })
    await ada.getByText('That code is not right').waitFor({ timeout: 10_000 })
    await ada.getByText('Port', { exact: true }).click()
  })
  await room.pair(ada)
  await frameOf(bob).locator('#count').waitFor({ timeout: 20_000 })

  await t.test('the page reaches neither the network, nor storage, nor the app around it', async () => {
    let hits = 0
    const spy = http.createServer((_req, res) => { hits++; res.end('x') })
    await new Promise<void>(r => spy.listen(0, '127.0.0.1', r))
    const outside = `http://127.0.0.1:${(spy.address() as { port: number }).port}`
    const tried = await frameOf(bob).locator('body').evaluate(async (body, url) => {
      const attempt = async (f: () => unknown): Promise<string> => { try { await f(); return 'reached' } catch { return 'refused' } }
      const box = document.createElement('div')
      box.innerHTML = `<img src="${url}/img"><div style="background:url(${url}/css)">x</div><iframe srcdoc="<img src='${url}/inner'>"></iframe><a id="out" href="${url}/link">x</a><video src="${url}/v"></video>`
      body.append(box)
      const link = box.querySelector<HTMLElement>('#out')!
      link.onclick = e => e.stopImmediatePropagation()
      link.click()
      Object.assign(document.createElement('a'), { href: `${url}/detached` }).click()
      navigator.sendBeacon(`${url}/beacon`, 'x')
      new WebSocket(url.replace('http', 'ws'))
      return Promise.all([attempt(() => fetch(url)), attempt(async () => { if ((await fetch(url)).ok) return; throw new Error() }), attempt(() => { new RTCPeerConnection() })])
    }, outside)
    await new Promise(r => setTimeout(r, 1500))
    spy.close()
    assert.equal(hits, 0)
    assert.deepEqual(tried.slice(1), ['refused', 'refused'])
    assert.equal(await frameOf(bob).locator('#count').innerText(), '0', 'still on the page')
    assert.deepEqual(await bob.locator('iframe').first().evaluate(f => [(f as HTMLIFrameElement).contentDocument, f.getAttribute('sandbox')]), [null, 'allow-scripts allow-forms allow-pointer-lock'])
  })

  await t.test('cookies scripts may not read never reach a page', async () => {
    assert.equal(await frameOf(bob).locator('body').evaluate(() => document.cookie), 'theme=dark')
  })

  await t.test('passwords and card numbers are neither sent nor logged, and guests cannot fill them in', async () => {
    await frameOf(ada).locator('#pw').pressSequentially('hunter2')
    await frameOf(ada).locator('#card').pressSequentially('4242')
    await frameOf(bob).locator('#card').pressSequentially('5555')
    await bob.getByText('Only the person sharing can fill in').waitFor({ timeout: 5000 })
    await new Promise(r => setTimeout(r, 1500))
    assert.deepEqual(await Promise.all(['#pw', '#card'].map(id => frameOf(bob).locator(id).inputValue())), ['', ''])
    assert.ok(!/hunter2|4242|5555/.test(JSON.stringify(await logOf(ada))))
  })

  await t.test('watch only: nothing happens, not even in one\'s own copy', async () => {
    await ada.getByRole('button', { name: 'Who may control the page' }).click()
    await ada.locator('.people select').selectOption('viewer')
    await bob.getByText('watching only', { exact: false }).first().waitFor({ timeout: 10_000 })
    await frameOf(bob).locator('#count').click()
    await bob.getByText('You are watching only').waitFor({ timeout: 5000 })
    await frameOf(bob).locator('#name').pressSequentially('no')
    assert.equal(await frameOf(bob).locator('#count').innerText(), '0')
    assert.equal(await frameOf(bob).locator('#name').inputValue(), '')
    await frameOf(ada).locator('#count').click()
    await until(async () => (await frameOf(bob).locator('#count').innerText()) === '1', 'still following')
    await ada.locator('.people select').selectOption('controller')
    await until(async () => !(await bob.locator('.status').innerText()).includes('watching'), 'control again')
  })

  await t.test('two people typing in one field end up with one text', async () => {
    const field = (p: typeof ada) => frameOf(p).locator('#note')
    await Promise.all([field(ada).pressSequentially('aaaaaa', { delay: 70 }), field(bob).pressSequentially('bbbbbb', { delay: 70 })])
    await until(async () => { const [a, b] = await Promise.all([field(ada).inputValue(), field(bob).inputValue()]); return a === b && a.replace(/[^ab]/g, '').length === 12 && a }, 'same text', 15_000)
  })

  await t.test('the hoster reloads and carries on; stopping ends it for everyone', async () => {
    await ada.reload()
    await ada.getByRole('heading', { name: 'Reconnect your browser' }).waitFor({ timeout: 20_000 })
    await bob.getByText('No direct connection to').first().waitFor({ timeout: 20_000 })
    await room.linked(ada, bob)
    // It was shown before, so it goes on for everyone.
    await room.pair(ada, { show: false })
    await frameOf(bob).locator('#count').waitFor({ timeout: 20_000 })
    await ada.getByRole('button', { name: 'Stop sharing' }).click()
    await bob.getByRole('heading', { name: 'Share a browser with everyone here' }).waitFor({ timeout: 10_000 })
    assert.equal(await bob.locator('iframe').count(), 0)
  })
})

test('a public room asks before anyone joins or shares', { timeout: 60_000 }, async (t: TestContext) => {
  const site = await startSite()
  t.after(() => site.close())
  const room = await openRoom({ site: site.url, visibility: 'public' })
  t.after(() => room.close())
  const [ada, bob] = await Promise.all([room.open('Ada'), room.open('Bob')])
  await ada.getByText('This room is public').waitFor()
  await room.linked(ada, bob)
  await room.pair(ada)
  await bob.getByText('anyone with the link can read').waitFor({ timeout: 10_000 })
  assert.equal(await bob.locator('iframe').count(), 0)
  await bob.getByRole('button', { name: 'Join in' }).click()
  await frameOf(bob).locator('#count').waitFor({ timeout: 20_000 })
})

test('in a call the links are up already, and the others dial before the hoster is ready', { timeout: 60_000 }, async (t: TestContext) => {
  const site = await startSite()
  t.after(() => site.close())
  const room = await openRoom({ site: site.url })
  t.after(() => room.close())
  const [ada, bob] = await Promise.all([room.open('Ada'), room.open('Bob')])
  await room.linked(ada, bob)
  // Ada's own view of the log lags behind Bob's.
  await ada.evaluate(() => {
    const { app } = globalThis as unknown as { app: { readView(): Promise<unknown> } }
    const read = app.readView.bind(app)
    app.readView = async () => { await new Promise(r => setTimeout(r, 1500)); return read() }
  })
  await room.pair(ada)
  // Sooner than a link without an answer is given up and dialed again.
  await frameOf(bob).locator('#count').waitFor({ timeout: 10_000 })
})
