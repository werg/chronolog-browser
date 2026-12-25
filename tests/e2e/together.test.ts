/// <reference lib="dom" />
/// <reference lib="dom.iterable" />
// SPDX-License-Identifier: MIT
// Looking at something together: who is here, where they point, what they see, and a map they zoom.
import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import type { Page } from 'playwright'
import { NetworkGuard } from '../../src/companion/share.js'
import { frameOf, logOf, openRoom, until } from './room.js'
import { startSite } from './site.js'

/** Which post is in the middle of the frame. */
const inView = (page: Page): Promise<string> => frameOf(page).locator('html').evaluate(() => document.elementFromPoint(100, innerHeight / 2)?.closest('article')?.id ?? '')
const scrolled = (page: Page): Promise<number> => frameOf(page).locator('html').evaluate(e => e.scrollTop)
const wheel = async (page: Page, by: number, x = 600, y = 450): Promise<void> => { await page.mouse.move(x, y); await page.mouse.wheel(0, by) }

test('a feed, looked at together', { timeout: 120_000 }, async (t: TestContext) => {
  const site = await startSite()
  t.after(() => site.close())
  const room = await openRoom({ site: `${site.url}/feed` })
  t.after(() => room.close())
  const [ada, bob] = await Promise.all([room.open('Ada'), room.open('Bob')])
  // Not everyone has the same window.
  await bob.setViewportSize({ width: 800, height: 600 })
  await room.linked(ada, bob)
  await room.pair(ada)
  for (const page of [ada, bob]) await frameOf(page).locator('#post0').waitFor({ timeout: 20_000 })
  const before = (await logOf(ada)).length

  await t.test('everyone sees who is here', async () => {
    for (const page of [ada, bob]) await page.getByText('2 here').waitFor({ timeout: 10_000 })
  })

  await t.test('who comes sees what the person sharing sees, until they scroll by themselves', async () => {
    await bob.getByRole('button', { name: 'Following Ada' }).waitFor({ timeout: 10_000 })
    // Following starts once the page has come to rest.
    await until(async () => { await wheel(ada, 300); return (await scrolled(bob)) > 1000 }, 'follows', 20_000)
    await until(async () => { const at = await inView(ada); return at !== '' && at === await inView(bob) }, 'the same post')
    await wheel(bob, 700, 400, 400)
    await bob.getByRole('button', { name: 'Follow Ada' }).waitFor({ timeout: 5000 })
    await bob.waitForTimeout(500)
    const mine = await scrolled(bob)
    await wheel(ada, -1000)
    await ada.waitForTimeout(500)
    assert.equal(await scrolled(bob), mine)
  })

  await t.test('and is brought back when asked', async () => {
    await ada.getByRole('button', { name: 'Take everyone to what you have in view' }).click()
    await bob.getByText('Ada is showing you something').waitFor({ timeout: 5000 })
    await until(async () => { const at = await inView(ada); return at !== '' && at === await inView(bob) }, 'the same post')
  })

  await t.test('a list inside the page too', async () => {
    await frameOf(ada).locator('html').evaluate(e => { e.scrollTop = 0 })
    await frameOf(ada).locator('#list').evaluate(e => { e.scrollTop = 600 })
    await until(async () => Math.abs((await frameOf(bob).locator('#list').evaluate(e => e.scrollTop)) - 600) < 3, 'the list')
  })

  await t.test('a pointer is on the same thing, however large the window, and goes when hidden', async () => {
    const button = frameOf(ada).locator('#row16')
    await button.scrollIntoViewIfNeeded()
    await frameOf(bob).locator('#row16').scrollIntoViewIfNeeded()
    await until(async () => {
      const on = await frameOf(bob).locator('#row16').boundingBox()
      return Boolean(on && on.y >= 0 && on.y < (bob.viewportSize()?.height ?? 0))
    }, 'the row is in view')
    await button.hover()
    const mark = bob.locator('.pointer[data-who="Ada"]')
    await mark.waitFor({ timeout: 5000 })
    await until(async () => {
      const at = await mark.locator('svg').boundingBox()
      const on = await frameOf(bob).locator('#row16').boundingBox()
      return Boolean(at && on && at.x >= on.x - 5 && at.x <= on.x + on.width && at.y >= on.y - 5 && at.y <= on.y + on.height)
    }, 'on the row')
    await ada.getByRole('button', { name: 'who may control the page' }).click()
    await ada.getByLabel('The others see where I point').uncheck()
    await mark.waitFor({ state: 'detached', timeout: 5000 })
    await ada.getByLabel('The others see where I point').check()
    await ada.getByRole('button', { name: 'who may control the page' }).click()
  })

  await t.test('none of it is in the log', async () => { assert.equal((await logOf(ada)).length, before) })

  await t.test('who only watches can ask for control', async () => {
    await ada.getByRole('button', { name: 'who may control the page' }).click()
    await ada.locator('.people select').selectOption('viewer')
    await bob.getByRole('button', { name: 'Ask the person sharing' }).click({ timeout: 10_000 })
    await ada.getByRole('button', { name: 'Let Bob click and type' }).click({ timeout: 10_000 })
    await until(async () => !(await bob.locator('.status').innerText()).includes('watching'), 'control')
    if (!(await ada.locator('.people select').isVisible())) await ada.getByRole('button', { name: 'who may control the page' }).click()
    assert.equal(await ada.locator('.people select').inputValue(), 'controller')
  })

  await t.test('“Just me” tells nobody where one points', async () => {
    await bob.mouse.move(300, 300)
    const mark = ada.locator('.pointer[data-who="Bob"]')
    await mark.waitFor({ timeout: 5000 })
    await bob.getByRole('button', { name: /^Use the page by yourself/ }).click()
    await mark.waitFor({ state: 'detached', timeout: 5000 })
    await bob.mouse.move(320, 340)
    await bob.waitForTimeout(400)
    assert.equal(await mark.count(), 0)
  })
})

test('a map, zoomed together', { timeout: 90_000 }, async (t: TestContext) => {
  const site = await startSite()
  t.after(() => site.close())
  const room = await openRoom({ site: `${site.url}/map` })
  t.after(() => room.close())
  const [ada, bob] = await Promise.all([room.open('Ada'), room.open('Bob')])
  await room.linked(ada, bob)
  await room.pair(ada)
  const zoom = (page: Page): Promise<string> => frameOf(page).locator('#zoom').innerText()
  for (const page of [ada, bob]) await frameOf(page).locator('#map').waitFor({ timeout: 20_000 })
  await bob.waitForTimeout(1000)

  await t.test('the wheel turns the map for everyone, as one entry', async () => {
    const box = (await frameOf(bob).locator('#map').boundingBox())!
    await bob.mouse.move(box.x + 300, box.y + 200)
    for (let i = 0; i < 6; i++) { await bob.mouse.wheel(0, 50); await bob.waitForTimeout(30) }
    for (const page of [bob, ada]) await until(async () => (await zoom(page)) === '300', 'zoomed')
    await until(async () => (await logOf(ada)).length > 0, 'logged')
    await ada.waitForTimeout(500)
    assert.equal(await zoom(ada), '300', 'once, not once per way it came')
    assert.ok((await logOf(ada)).every(o => o.kind === 'wheel'))
  })

  await t.test('and is where it was for someone who comes later', async () => {
    const cy = await room.open('Cy')
    await until(async () => (await zoom(cy)) === '300', 'replayed', 20_000)
    await cy.context().close()
  })

  await t.test('copies that went apart are brought together at the address one of them has', async () => {
    await frameOf(bob).locator('html').evaluate(() => { history.replaceState(null, '', '/map?at=38.72,-9.14,16z') })
    await until(async () => (await bob.getByLabel('Address').inputValue()).endsWith('16z'), 'its own address')
    await bob.getByRole('button', { name: 'Take everyone to what you have in view' }).click()
    for (const page of [ada, bob]) await until(async () => (await page.getByLabel('Address').inputValue()).endsWith('16z') && (await zoom(page)) === '0', 'opened there', 15_000)
    await ada.getByText('Bob opened').waitFor({ timeout: 5000 })
    await bob.waitForTimeout(1500)
  })

  await t.test('scrolling past it is nobody else’s business', async () => {
    // Bob brought her here, so she goes along with him until she says otherwise.
    await ada.getByRole('button', { name: 'Following Bob' }).click()
    const entries = (await logOf(ada)).length
    await wheel(bob, 300, 600, 640)
    await until(async () => (await scrolled(bob)) > 0, 'scrolled')
    await bob.waitForTimeout(500)
    assert.equal((await logOf(ada)).length, entries)
    assert.equal(await scrolled(ada), 0)
  })
})

test('a large site', { timeout: 120_000 }, async (t: TestContext) => {
  const site = await startSite()
  t.after(() => site.close())
  const room = await openRoom({ site: `${site.url}/large` })
  t.after(() => room.close())
  const [ada, bob] = await Promise.all([room.open('Ada'), room.open('Bob')])
  await room.linked(ada, bob)
  await room.pair(ada)

  await t.test('opens, and may do with the global names what it likes', async () => {
    for (const page of [ada, bob]) await until(async () => (await frameOf(page).locator('#where').innerText({ timeout: 500 })) === '/large', 'opened', 45_000)
  })

  await t.test('its map zooms in a copy that is put together differently', async () => {
    await frameOf(ada).locator('#layers').evaluate(el => {
      const map = el.firstElementChild!
      for (let i = 0; i < 3; i++) map.before(document.createElement('div'))
    })
    await bob.waitForTimeout(500)
    const box = (await frameOf(bob).locator('canvas').boundingBox())!
    await bob.mouse.move(box.x + 300, box.y + 200)
    for (let i = 0; i < 3; i++) { await bob.mouse.wheel(0, 100); await bob.waitForTimeout(50) }
    for (const page of [bob, ada]) await until(async () => (await frameOf(page).locator('#zoom').innerText()) === '300', 'zoomed')
  })
})

test('a page looks as it does elsewhere', { timeout: 60_000 }, async (t: TestContext) => {
  const site = await startSite()
  t.after(() => site.close())
  const room = await openRoom({ site: `${site.url}/look`, guard: new NetworkGuard({ allowOrigins: [site.url, site.url.replace('127.0.0.1', 'localhost')] }) })
  t.after(() => room.close())
  const ada = await room.open('Ada')
  await room.pair(ada)
  const page = frameOf(ada)

  await t.test('fonts with a name of two words are used', async () => {
    for (const id of ['styled', 'scripted']) await until(async () => (await page.locator(`#${id}`).evaluate(el => (el as HTMLElement).offsetWidth)) > 200, `${id} text is wide`, 15_000)
  })

  await t.test('a font from another site that calls it something else is used', async () => {
    await until(async () => (await page.locator('#far').evaluate(el => (el as HTMLElement).offsetWidth)) > 200, 'far text is wide', 15_000)
  })

  await t.test('pictures from styles are there again when the site draws its list anew', async () => {
    await until(() => page.locator('#rows.again .logo').evaluateAll(all => all.length === 1 && getComputedStyle(all[0]).content.includes('blob:')), 'shown again', 15_000)
  })

  await t.test('a picture that was made before it was added is shown', async () => {
    await until(async () => (await page.locator('#late').evaluate(el => (el as HTMLImageElement).naturalWidth)) > 0, 'shown', 15_000)
  })

  await t.test('sites find no cookieStore, which throws in a sandbox', async () => {
    assert.equal(await page.locator('#consent').innerText(), 'document.cookie')
  })
})

test('results are the same in windows of other sizes, and requests go out as the page made them', { timeout: 60_000 }, async (t: TestContext) => {
  const site = await startSite()
  t.after(() => site.close())
  const room = await openRoom({ site: `${site.url}/window`, guard: new NetworkGuard({ allowOrigins: [site.url, site.url.replace('127.0.0.1', 'localhost')] }) })
  t.after(() => room.close())
  const [ada, bob] = await Promise.all([room.open('Ada'), room.open('Bob')])
  await ada.setViewportSize({ width: 1500, height: 740 })
  await room.linked(ada, bob)
  await room.pair(ada)
  const text = (page: Page, id: string) => frameOf(page).locator(`#${id}`).innerText()
  for (const page of [ada, bob]) await until(async () => /^result/.test(await text(page, 'results')), 'has results')
  assert.equal(await text(bob, 'results'), await text(ada, 'results'))
  await frameOf(bob).locator('#again').click()
  for (const page of [ada, bob]) await until(async () => /^result/.test(await text(page, 'again')), 'has new results')
  assert.equal(await text(bob, 'again'), await text(ada, 'again'))
  assert.notEqual(await text(ada, 'again'), await text(ada, 'results'))
  for (const page of [ada, bob]) assert.deepEqual([await text(page, 'anonymous'), await text(page, 'opaque')], ['nobody', 'opaque'])
})

test('a map zooms on the same place in windows of other sizes', { timeout: 60_000 }, async (t: TestContext) => {
  const site = await startSite()
  t.after(() => site.close())
  const room = await openRoom({ site: `${site.url}/atlas` })
  t.after(() => room.close())
  const [ada, bob] = await Promise.all([room.open('Ada'), room.open('Bob')])
  await ada.setViewportSize({ width: 1500, height: 740 })
  await room.linked(ada, bob)
  await room.pair(ada)
  const box = (await frameOf(bob).locator('#atlas-map').boundingBox())!
  await bob.mouse.move(box.x + box.width / 2 + 200, box.y + 210)
  for (let i = 0; i < 5; i++) { await bob.mouse.wheel(0, -100); await bob.waitForTimeout(i === 2 ? 400 : 60) }
  for (const page of [bob, ada]) await until(async () => (await frameOf(page).locator('#spots').innerText()) === Array(5).fill('200,10').join(' '), 'zoomed there each time')
})

test('a map that lost a turn of the wheel in one copy gets to where it is for whoever turned it', { timeout: 60_000 }, async (t: TestContext) => {
  const site = await startSite()
  t.after(() => site.close())
  const room = await openRoom({ site: `${site.url}/steps` })
  t.after(() => room.close())
  const [ada, bob] = await Promise.all([room.open('Ada'), room.open('Bob')])
  await ada.setViewportSize({ width: 1500, height: 740 })
  await room.linked(ada, bob)
  await room.pair(ada)
  await frameOf(bob).locator('canvas').waitFor()
  const box = (await frameOf(ada).locator('canvas').boundingBox())!
  await ada.mouse.move(box.x + 700, box.y + 200)
  for (let i = 0; i < 3; i++) { await ada.mouse.wheel(0, -120); await ada.waitForTimeout(60) }
  for (const page of [ada, bob]) await until(async () => (await frameOf(page).locator('#zoom').innerText()) === '16', 'as far in')
  await ada.waitForTimeout(3000)
  for (const page of [ada, bob]) assert.equal(await frameOf(page).locator('#zoom').innerText(), '16', 'and no further')
})
