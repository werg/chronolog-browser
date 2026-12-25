/// <reference lib="dom" />
/// <reference lib="dom.iterable" />
// SPDX-License-Identifier: MIT
// Three members in one room, each with a live copy of one page, linked by WebRTC.
import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import type { Page } from 'playwright'
import { frameOf, logOf, openRoom, until } from './room.js'
import { startSite } from './site.js'

test('one page, live for everyone', { timeout: 90_000 }, async (t: TestContext) => {
  const site = await startSite()
  t.after(() => site.close())
  const room = await openRoom({ site: site.url })
  t.after(() => room.close())
  const [ada, bob] = await Promise.all([room.open('Ada'), room.open('Bob')])
  await room.linked(ada, bob)
  await room.pair(ada)
  const text = (page: Page, id: string): Promise<string> => frameOf(page).locator(id).innerText()
  const both = async (id: string, expected: RegExp | string): Promise<void> => {
    for (const page of [ada, bob]) await until(async () => { const v = await text(page, id); return typeof expected === 'string' ? v === expected : expected.test(v) }, `${id} ${expected}`)
  }

  await t.test('the site\'s own scripts run in every copy, with the same data', async () => {
    await both('#who', `${site.url}/ theme=dark true`)
    await both('#worker', '42/worker.js')
    await both('#ticks', 'tick 2')
    await both('#store', 'v2/1')
    await both('#feed', /^feed 1 /)
    await both('#socket', 'welcome;echo hi;')
    for (const id of ['#random', '#feed', '#clock']) assert.equal(await text(ada, id), await text(bob, id), id)
    assert.deepEqual([site.counts['GET /'], site.counts['GET /inner'], site.counts['GET /api/feed'], site.counts.sockets, site.counts.messages, site.counts['GET /style.css']], [1, 1, 1, 1, 1, 2])
    assert.equal(site.counts['GET /analytics.js'], undefined)
    assert.equal(site.counts['GET /old.js'], undefined)
    for (const page of [ada, bob]) {
      assert.equal(await frameOf(page).locator('#global-cookie-message').count(), 0)
      assert.equal(await frameOf(page).locator('[data-component="ad-slot"]').count(), 0)
      assert.equal(await frameOf(page).locator('#paywall').count(), 0)
      assert.equal(await frameOf(page).locator('.g-recaptcha').count(), 0)
      assert.equal(await frameOf(page).locator('.StripeElement').count(), 0)
      assert.equal(await frameOf(page).locator('#dux-privacy').count(), 0)
      assert.equal(await frameOf(page).locator('#credential_picker_container').count(), 0)
    }
    for (const page of [ada, bob]) {
      assert.deepEqual(await frameOf(page).locator('html').evaluate(() => [typeof (window as any).__tracked, typeof (window as any).__old, typeof (window as any).gtag]), ['undefined', 'undefined', 'function'])
    }
  })

  await t.test('styles and images arrive; missing ones say so', async () => {
    const look = (page: Page) => frameOf(page).locator('html').evaluate(() => [
      getComputedStyle(document.querySelector('h1')!).color, (document.querySelector('#pic') as HTMLImageElement).naturalWidth, (document.querySelector('#none') as HTMLImageElement).alt,
      (document.querySelector('#pic') as HTMLImageElement).src.split('/').pop(), getComputedStyle(document.querySelector('#next')!).backgroundImage.slice(0, 9),
    ])
    for (const page of [ada, bob]) await until(async () => JSON.stringify(await look(page)) === JSON.stringify(['rgb(1, 2, 3)', 10, 'gone', 'pic.svg', 'url("blob']), 'looks')
  })

  await t.test('clicks: anywhere, in shadow roots and in embedded pages', async () => {
    await frameOf(bob).locator('#count').click()
    await frameOf(ada).locator('#count').click()
    await both('#count', '2')
    await frameOf(bob).locator('my-box button').click()
    await both('my-box button', 'clicked')
    await frameOf(ada).frameLocator('#inner').locator('#in').click()
    await until(async () => (await frameOf(bob).frameLocator('#inner').locator('#in').innerText()) === 'inner clicked', 'inner')
    await frameOf(bob).locator('#more').click()
    await both('#more-out', 'lazy /lazy.js')
  })

  await t.test('typing shows letter by letter and is one entry in the log', async () => {
    // A presence beat is about 4 kB and goes out every few seconds. Count only what typing itself sends.
    const sent = async (): Promise<number> => (await bob.evaluate(() => (globalThis as any).view.traffic())).sent as number
    const quiet = async (): Promise<boolean> => {
      const before = await sent()
      await new Promise(r => setTimeout(r, 150))
      return await sent() === before
    }
    await until(quiet, 'quiet')
    const beat = await sent()
    await until(async () => (await sent()) - beat > 3000, 'beat', 8_000)
    await until(quiet, 'quiet')
    const before = await bob.evaluate(() => (globalThis as any).view.traffic())
    const seen = new Set<string>()
    const watch = (async () => { while (!seen.has('HELLO THERE')) { seen.add(await text(ada, '#echo')); await new Promise(r => setTimeout(r, 15)) } })()
    await frameOf(bob).locator('#name').pressSequentially('hello there', { delay: 60 })
    await watch
    assert.ok(seen.size > 5, `saw ${[...seen]}`)
    await until(async () => (await logOf(bob)).some(o => o.text === 'hello there'), 'logged')
    assert.equal((await logOf(bob)).filter(o => o.kind === 'text').length, 1)
    const after = await bob.evaluate(() => (globalThis as any).view.traffic())
    assert.ok(after.sent - before.sent < 3000, `${after.sent - before.sent} bytes`)
    // In the middle of a text, and in rich text.
    await frameOf(ada).locator('#name').press('Home')
    await frameOf(ada).locator('#name').pressSequentially('oh ')
    await both('#echo', 'OH HELLO THERE')
    await frameOf(ada).locator('#rich').pressSequentially('rich')
    await both('#rich', 'rich')
  })

  await t.test('boxes, lists, keys and history', async () => {
    await frameOf(bob).getByText('Box').click()
    await frameOf(bob).locator('#pick').focus()
    await bob.keyboard.press('b')
    await until(() => frameOf(ada).locator('#box').isChecked(), 'checked')
    await until(async () => (await frameOf(ada).locator('#pick').inputValue()) === 'b', 'picked')
    await frameOf(bob).locator('h1').click()
    await bob.keyboard.press('j')
    await both('#feed', 'j pressed')
    await frameOf(ada).locator('#push').click()
    await both('#feed', '/pushed')
    assert.equal(await bob.getByLabel('Address').inputValue(), `${site.url}/pushed`)
    await bob.getByRole('button', { name: 'Back', exact: true }).click()
    await both('#feed', '/')
  })

  await t.test('drawing', async () => {
    const canvas = frameOf(bob).locator('#board')
    await canvas.scrollIntoViewIfNeeded()
    const box = (await canvas.boundingBox())!
    await bob.mouse.move(box.x + 20, box.y + 20)
    await bob.mouse.down()
    for (let i = 1; i <= 30; i++) await bob.mouse.move(box.x + 20 + i * 10, box.y + 20 + (i % 7) * 15)
    await bob.mouse.up()
    const drawing = (page: Page) => frameOf(page).locator('#board').evaluate(c => (c as HTMLCanvasElement).toDataURL())
    await until(async () => (await frameOf(ada).locator('#board').getAttribute('data-done')) === '1', 'drawn')
    assert.equal(await drawing(ada), await drawing(bob))
    assert.equal((await logOf(bob)).filter(o => o.kind === 'drag').length, 1)
  })

  await t.test('a guest submits once, after the hoster agreed', async () => {
    await frameOf(bob).locator('#save').click()
    const ask = ada.getByRole('alertdialog')
    await ask.waitFor({ timeout: 5000 })
    assert.equal(site.counts['POST /api/save'], undefined)
    await ask.getByRole('button', { name: 'Allow once' }).click()
    await both('#saved', 'saved 1')
    await frameOf(ada).locator('#save').click()
    await both('#saved', 'saved 2')
    assert.equal(site.counts['POST /api/save'], 2)
  })

  await t.test('someone who comes later sees the same page as it is now', async () => {
    const cy = await room.open('Cy')
    await until(async () => (await text(cy, '#saved')) === 'saved 2', 'replayed', 25_000)
    for (const id of ['#random', '#count', '#echo', '#rich', '#more-out', 'my-box button', '#socket']) assert.equal(await text(cy, id), await text(ada, id), id)
    assert.equal(await frameOf(cy).locator('#board').evaluate(c => (c as HTMLCanvasElement).toDataURL()), await frameOf(ada).locator('#board').evaluate(c => (c as HTMLCanvasElement).toDataURL()))
    assert.deepEqual([site.counts['GET /'], site.counts['POST /api/save'], site.counts['GET /api/feed'], site.counts.sockets], [1, 2, 1, 1], 'the site noticed nothing')
    await cy.context().close()
  })

  await t.test('links and forms take everyone along', async () => {
    await frameOf(bob).locator('#next').click()
    await both('h1', 'Next page')
    await both('p', '/next?x=1')
    await ada.getByLabel('Address').fill(site.url)
    await ada.getByLabel('Address').press('Enter')
    await both('h1', 'Home')
    await frameOf(ada).locator('#q').pressSequentially('abc')
    await frameOf(ada).locator('#send').click()
    await both('h1', 'Got q=abc')
    assert.equal(site.counts['POST /sent'], 1)
  })
})
